export const A4_WORKER_BOOTSTRAP_SOURCE = `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs");
const path = require("node:path");
const url = require("node:url");
const NodeModule = require("node:module");
const { DatabaseSync: PrivateDatabaseSync } = require("node:sqlite");

Reflect.defineProperty(globalThis, "fetch", {
  value: undefined,
  writable: true,
  configurable: true,
});
globalThis.fetch = undefined;

Reflect.defineProperty(globalThis, "WebSocket", {
  value: undefined,
  writable: true,
  configurable: true,
});
globalThis.WebSocket = undefined;

const A4_SDK_SOURCE = "export function definePlugin(def) { return def; }\\n";

const BLOCKED_SPECIFIERS = new Set([
  "node:sqlite",
  "sqlite",
  "node:net",
  "net",
  "node:http",
  "http",
  "node:https",
  "https",
  "node:http2",
  "http2",
  "node:tls",
  "tls",
  "node:dns",
  "dns",
  "node:dgram",
  "dgram",
  "node:child_process",
  "child_process",
  "node:worker_threads",
  "worker_threads",
  "node:vm",
  "vm",
  "node:wasi",
  "wasi",
  "node:inspector",
  "inspector",
]);

function createAccessDeniedError(message) {
  return Object.assign(new Error(message), { code: "ERR_ACCESS_DENIED" });
}

function isBlockedModuleSpecifier(specifier) {
  if (typeof specifier !== "string") return false;
  const clean = specifier.split(/[?#]/, 1)[0];
  if (BLOCKED_SPECIFIERS.has(clean)) return true;
  if (clean.startsWith("node:")) {
    const rest = clean.slice(5);
    const root = "node:" + rest.split("/", 1)[0];
    return BLOCKED_SPECIFIERS.has(root);
  }
  if (!clean.startsWith(".") && !clean.startsWith("/") && !clean.startsWith("@")) {
    const root = clean.split("/", 1)[0];
    return BLOCKED_SPECIFIERS.has(root);
  }
  return false;
}

NodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@a4/sdk" || specifier === "a4:sdk") {
      return {
        shortCircuit: true,
        url: "a4:sdk",
      };
    }
    if (isBlockedModuleSpecifier(specifier)) {
      throw createAccessDeniedError(
        \`Access to \${specifier} is denied in A4 plugin sandbox\`,
      );
    }
    return nextResolve(specifier, context);
  },
  load(targetUrl, context, nextLoad) {
    if (targetUrl === "a4:sdk") {
      return {
        shortCircuit: true,
        format: "module",
        source: A4_SDK_SOURCE,
      };
    }
    if (typeof targetUrl === "string" && targetUrl.startsWith("node:") && isBlockedModuleSpecifier(targetUrl)) {
      throw createAccessDeniedError(
        \`Access to \${targetUrl} is denied in A4 plugin sandbox\`,
      );
    }
    return nextLoad(targetUrl, context);
  },
});

if (!parentPort) {
  throw new Error("A4 plugin bootstrap must run inside a worker_threads Worker");
}

const callScopeStorage = new AsyncLocalStorage();

const pluginId = typeof workerData?.pluginId === "string" ? workerData.pluginId : "unknown";
const entryPath = typeof workerData?.entryPath === "string" ? workerData.entryPath : "";
const lane = workerData?.lane === "tool" ? "tool" : "primary";
const grantedCapabilities = Array.isArray(workerData?.grantedCapabilities)
  ? workerData.grantedCapabilities.filter((item) => typeof item === "string")
  : [];

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

const frozenConfig = deepFreeze(
  workerData?.frozenConfig && typeof workerData.frozenConfig === "object" && !Array.isArray(workerData.frozenConfig)
    ? structuredClone(workerData.frozenConfig)
    : {},
);
const baseReadRoots = Array.isArray(workerData?.baseReadRoots)
  ? workerData.baseReadRoots.filter((item) => typeof item === "string")
  : [];
const baseWriteRoots = Array.isArray(workerData?.baseWriteRoots)
  ? workerData.baseWriteRoots.filter((item) => typeof item === "string")
  : [];
const baseRootAliases = Array.isArray(workerData?.baseRootAliases)
  ? workerData.baseRootAliases.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof item.raw === "string" &&
        typeof item.canonical === "string",
    )
  : [];

function isInsideOrEqual(candidatePath, rootPath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isInsideAnyRoot(candidatePath, roots) {
  for (const root of roots) {
    if (isInsideOrEqual(candidatePath, root)) {
      return true;
    }
  }
  return false;
}

function applyRootAliases(resolvedPath, aliases) {
  for (const alias of aliases) {
    if (resolvedPath === alias.raw) {
      return alias.canonical;
    }
    const rel = path.relative(alias.raw, resolvedPath);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return path.join(alias.canonical, rel);
    }
  }
  return resolvedPath;
}

function canonicalizePathInWorker(rawPath, trustedCanonicalRoots, aliases) {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0 || rawPath.includes("\\0")) {
    throw createAccessDeniedError("SQLite path outside approved scope");
  }
  const trimmed = rawPath.trim();
  if (trimmed === ":memory:" || /^file:/i.test(trimmed)) {
    throw createAccessDeniedError("SQLite path outside approved scope");
  }
  let current = applyRootAliases(path.resolve(rawPath), aliases);
  const tail = [];
  while (true) {
    try {
      const realAncestor = fs.realpathSync(current);
      return tail.length === 0
        ? realAncestor
        : path.join(realAncestor, ...tail.slice().reverse());
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : undefined;
      if (code === "ERR_ACCESS_DENIED") {
        throw createAccessDeniedError("SQLite path outside approved scope");
      }
      if (code === "ENOENT") {
        if (trustedCanonicalRoots.has(current)) {
          return tail.length === 0
            ? current
            : path.join(current, ...tail.slice().reverse());
        }
        const parent = path.dirname(current);
        if (parent === current) {
          throw createAccessDeniedError("SQLite path outside approved scope");
        }
        tail.push(path.basename(current));
        current = parent;
        continue;
      }
      throw error;
    }
  }
}

function resolveActiveRoots() {
  const store = callScopeStorage.getStore();
  const rawRead = [...baseReadRoots, ...(Array.isArray(store?.readRoots) ? store.readRoots : [])];
  const rawWrite = [
    ...baseWriteRoots,
    ...(Array.isArray(store?.writeRoots) ? store.writeRoots : []),
  ];
  const aliases = [
    ...baseRootAliases,
    ...(Array.isArray(store?.rootAliases) ? store.rootAliases : []),
  ];
  const trusted = new Set([...rawRead, ...rawWrite]);
  const readRoots = Array.from(
    new Set(rawRead.map((root) => canonicalizePathInWorker(root, trusted, aliases))),
  );
  const writeRoots = Array.from(
    new Set(rawWrite.map((root) => canonicalizePathInWorker(root, trusted, aliases))),
  );
  const canonicalTrusted = new Set([...trusted, ...readRoots, ...writeRoots]);
  return { readRoots, writeRoots, aliases, trusted: canonicalTrusted };
}

function openScopedSqlite(targetPath, options) {
  const readOnly = options?.readOnly === true;
  const { readRoots, writeRoots, aliases, trusted } = resolveActiveRoots();
  const canonicalTarget = canonicalizePathInWorker(targetPath, trusted, aliases);

  if (readOnly) {
    if (!isInsideAnyRoot(canonicalTarget, readRoots) && !isInsideAnyRoot(canonicalTarget, writeRoots)) {
      throw createAccessDeniedError("SQLite path outside approved scope");
    }
  } else {
    if (!isInsideAnyRoot(canonicalTarget, writeRoots)) {
      throw createAccessDeniedError("SQLite path outside approved scope");
    }
    const parentDir = path.dirname(canonicalTarget);
    let parentExists = false;
    try {
      parentExists = fs.existsSync(parentDir);
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ERR_ACCESS_DENIED") {
        throw createAccessDeniedError("SQLite path outside approved scope");
      }
      throw error;
    }
    if (!parentExists) {
      if (!isInsideAnyRoot(parentDir, writeRoots)) {
        throw createAccessDeniedError("SQLite path outside approved scope");
      }
      fs.mkdirSync(parentDir, { recursive: true });
    }
    const canonicalParent = canonicalizePathInWorker(parentDir, trusted, aliases);
    if (
      !isInsideAnyRoot(canonicalParent, writeRoots) &&
      !writeRoots.includes(canonicalTarget)
    ) {
      throw createAccessDeniedError("SQLite path outside approved scope");
    }
  }

  const db = readOnly
    ? new PrivateDatabaseSync(canonicalTarget, { readOnly: true })
    : new PrivateDatabaseSync(canonicalTarget);
  const rawTimeout = options?.busyTimeoutMs;
  const clampedBusyTimeout = Math.max(
    100,
    Math.min(
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
        ? Math.trunc(rawTimeout)
        : 2000,
      2500,
    ),
  );
  try {
    db.exec(\`PRAGMA busy_timeout = \${clampedBusyTimeout};\`);
  } catch {
    // Read-only or locked SQLite files may reject PRAGMA mutations.
  }

  return {
    exec: (sql) => {
      db.exec(sql);
    },
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return {
        all: (...params) => stmt.all(...params),
        get: (...params) => stmt.get(...params),
        run: (...params) => stmt.run(...params),
      };
    },
    close: () => {
      db.close();
    },
  };
}

let nextRpcId = 1;
const pendingRpcs = new Map();
let nextMcpOpId = 1;
const pendingMcpOps = new Map();
const activeInvocations = new Map();

function callMcpOperation(invocationToken, operation, payload) {
  const opCallId = nextMcpOpId++;
  return new Promise((resolve, reject) => {
    pendingMcpOps.set(opCallId, { resolve, reject });
    parentPort.postMessage({
      type: "mcp_op_call",
      opCallId,
      invocationToken,
      operation,
      payload,
    });
  });
}

function buildScopedOperations(invocationToken, allowedOps, signal) {
  const allowedSet = new Set(Array.isArray(allowedOps) ? allowedOps : []);
  const invokeOp = (operation) => (payload) => {
    if (signal.aborted) {
      return Promise.reject(Object.assign(new Error("Invocation aborted"), { code: "ERR_ABORTED" }));
    }
    return callMcpOperation(
      invocationToken,
      operation,
      payload && typeof payload === "object" ? payload : {},
    );
  };
  const operations = {};
  const orchestration = {};
  const orchOps = [
    ["orchestration.capabilities", "capabilities"],
    ["orchestration.delegate", "delegate"],
    ["orchestration.resolve", "resolve"],
    ["orchestration.send", "send"],
    ["orchestration.awaitTask", "awaitTask"],
    ["orchestration.taskStatus", "taskStatus"],
    ["orchestration.cancel", "cancel"],
  ];
  for (const [opName, method] of orchOps) {
    if (allowedSet.has(opName)) {
      orchestration[method] = invokeOp(opName);
    }
  }
  if (Object.keys(orchestration).length > 0) {
    operations.orchestration = Object.freeze(orchestration);
  }
  const skills = {};
  const skillOps = [
    ["skills.list", "list"],
    ["skills.read", "read"],
  ];
  for (const [opName, method] of skillOps) {
    if (allowedSet.has(opName)) {
      skills[method] = invokeOp(opName);
    }
  }
  if (Object.keys(skills).length > 0) {
    operations.skills = Object.freeze(skills);
  }
  return Object.freeze(operations);
}

function callHostRpc(method, args) {
  const rpcId = nextRpcId++;
  const activeCallId = callScopeStorage.getStore()?.callId;
  return new Promise((resolve, reject) => {
    pendingRpcs.set(rpcId, { resolve, reject });
    parentPort.postMessage({
      type: "host_rpc",
      rpcId,
      callId: activeCallId,
      method,
      args,
    });
  });
}

function postLog(level, message, detail) {
  const formattedMessage = typeof message === "string" ? message : String(message);
  try {
    parentPort.postMessage({
      type: "log",
      level,
      message: formattedMessage,
      detail,
    });
  } catch {
    parentPort.postMessage({
      type: "log",
      level,
      message: formattedMessage,
      detail: detail instanceof Error ? { name: detail.name, message: detail.message } : String(detail),
    });
  }
}

function hasGrantedCapability(capability) {
  if (grantedCapabilities.includes(capability)) return true;
  if (capability === "provider.rewind.byTimestamp") {
    return grantedCapabilities.includes("provider.rollback");
  }
  if (capability === "provider.fork.head") {
    return grantedCapabilities.includes("provider.fork");
  }
  if (capability === "provider.beforeSpawn") {
    return grantedCapabilities.includes("process.beforeSpawn");
  }
  return false;
}

const rewindHandlersByDriver = new Map();
const forkHandlersByDriver = new Map();
const beforeSpawnHandlersByDriver = new Map();
const acpInstructionsHandlers = [];
const rpcHandlersByMethod = new Map();

const contributedSessionDefaults = [];
const contributedInstructionPatches = [];
const contributedCatalogRules = [];
const contributedCatalogPatches = [];
const contributedTools = new Map();
const contributedTextTransforms = new Map();
const contributedObservers = new Map();
let contributionOpen = false;

function assertContributionOpen(apiName) {
  if (!contributionOpen) {
    throw createAccessDeniedError(
      \`Plugin "\${pluginId}" called \${apiName} outside synchronous contribute(ctx)\`,
    );
  }
}

function cloneJsonSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

const contributionCtx = Object.freeze({
  config: frozenConfig,
  harness: Object.freeze({
    configureSessionDefaults: (rules) => {
      assertContributionOpen("harness.configureSessionDefaults");
      if (!hasGrantedCapability("harness.session.defaults")) {
        postLog(
          "warn",
          \`Plugin "\${pluginId}" attempted harness.configureSessionDefaults without granted capability\`,
        );
        return;
      }
      if (!Array.isArray(rules)) return;
      for (const rule of rules) {
        if (rule && typeof rule === "object") {
          contributedSessionDefaults.push(cloneJsonSafe(rule));
        }
      }
    },
    configureInstructions: (patches) => {
      assertContributionOpen("harness.configureInstructions");
      if (!hasGrantedCapability("harness.instructions")) {
        postLog(
          "warn",
          \`Plugin "\${pluginId}" attempted harness.configureInstructions without granted capability\`,
        );
        return;
      }
      if (!Array.isArray(patches)) return;
      for (const patch of patches) {
        if (patch && typeof patch === "object") {
          contributedInstructionPatches.push(cloneJsonSafe(patch));
        }
      }
    },
  }),
  mcp: Object.freeze({
    configureCatalog: (input) => {
      assertContributionOpen("mcp.configureCatalog");
      if (!input || typeof input !== "object") return;
      if (Array.isArray(input.rules)) {
        if (!hasGrantedCapability("mcp.catalog.visibility")) {
          postLog(
            "warn",
            \`Plugin "\${pluginId}" attempted mcp.configureCatalog(rules) without mcp.catalog.visibility\`,
          );
        } else {
          for (const rule of input.rules) {
            if (rule && typeof rule === "object") {
              contributedCatalogRules.push(cloneJsonSafe(rule));
            }
          }
        }
      }
      if (Array.isArray(input.patches)) {
        if (!hasGrantedCapability("mcp.catalog.presentation")) {
          postLog(
            "warn",
            \`Plugin "\${pluginId}" attempted mcp.configureCatalog(patches) without mcp.catalog.presentation\`,
          );
        } else {
          for (const patch of input.patches) {
            if (patch && typeof patch === "object") {
              contributedCatalogPatches.push(cloneJsonSafe(patch));
            }
          }
        }
      }
    },
    registerTool: (def) => {
      assertContributionOpen("mcp.registerTool");
      if (!hasGrantedCapability("mcp.tools.register")) {
        postLog(
          "warn",
          \`Plugin "\${pluginId}" attempted mcp.registerTool without mcp.tools.register\`,
        );
        return;
      }
      if (!def || typeof def !== "object" || typeof def.name !== "string" || typeof def.execute !== "function") {
        throw new Error(\`Plugin "\${pluginId}" registerTool requires name and execute function\`);
      }
      const ops = Array.isArray(def.operations)
        ? def.operations.filter((op) => typeof op === "string")
        : [];
      if (ops.length > 0 && !hasGrantedCapability("mcp.operations.invoke")) {
        postLog(
          "warn",
          \`Plugin "\${pluginId}" registered tool "\${def.name}" with operations without mcp.operations.invoke\`,
        );
        return;
      }
      const descriptor = cloneJsonSafe({
        name: def.name.trim(),
        description: typeof def.description === "string" ? def.description : "",
        inputSchema: def.inputSchema,
        outputSchema: def.outputSchema,
        operations: ops,
        deadlineMs: typeof def.deadlineMs === "number" ? def.deadlineMs : 30000,
        ...(typeof def.requestIdParameter === "string"
          ? { requestIdParameter: def.requestIdParameter }
          : {}),
      });
      contributedTools.set(descriptor.name, { descriptor, execute: def.execute });
    },
    transformModelText: (filter, handler) => {
      assertContributionOpen("mcp.transformModelText");
      if (!hasGrantedCapability("mcp.results.transform")) {
        postLog(
          "warn",
          \`Plugin "\${pluginId}" attempted mcp.transformModelText without mcp.results.transform\`,
        );
        return;
      }
      if (
        !filter ||
        typeof filter !== "object" ||
        typeof filter.id !== "string" ||
        !Array.isArray(filter.match) ||
        typeof handler !== "function"
      ) {
        return;
      }
      const descriptor = cloneJsonSafe({
        id: filter.id.trim(),
        match: filter.match.filter((item) => typeof item === "string"),
      });
      contributedTextTransforms.set(descriptor.id, { descriptor, handler });
    },
    observeExecution: (filter, handler) => {
      assertContributionOpen("mcp.observeExecution");
      if (!hasGrantedCapability("mcp.results.observe")) {
        postLog(
          "warn",
          \`Plugin "\${pluginId}" attempted mcp.observeExecution without mcp.results.observe\`,
        );
        return;
      }
      if (
        !filter ||
        typeof filter !== "object" ||
        typeof filter.id !== "string" ||
        !Array.isArray(filter.match) ||
        typeof handler !== "function"
      ) {
        return;
      }
      const descriptor = cloneJsonSafe({
        id: filter.id.trim(),
        match: filter.match.filter((item) => typeof item === "string"),
      });
      contributedObservers.set(descriptor.id, { descriptor, handler });
    },
  }),
});

function registerDriverHandler(map, capability, driver, handler) {
  if (typeof driver !== "string" || driver.trim().length === 0 || typeof handler !== "function") {
    return;
  }
  if (!hasGrantedCapability(capability)) {
    postLog(
      "warn",
      \`Plugin "\${pluginId}" attempted to register \${capability} without granted capability\`,
    );
    return;
  }
  const key = driver.trim();
  const existing = map.get(key);
  if (existing) {
    existing.push(handler);
  } else {
    map.set(key, [handler]);
  }
}

const ctx = {
  pluginId,
  hasCapability: (capability) => grantedCapabilities.includes(capability),
  getConfig: () => callHostRpc("getConfig", []),
  logger: {
    info: (message, detail) => postLog("info", message, detail),
    warn: (message, detail) => postLog("warn", message, detail),
    error: (message, detail) => postLog("error", message, detail),
  },
  storage: {
    get: (key) => callHostRpc("storage.get", [key]),
    set: (key, value) => callHostRpc("storage.set", [key, value]),
    delete: (key) => callHostRpc("storage.delete", [key]),
  },
  sqlite: {
    open: (targetPath, options) => openScopedSqlite(targetPath, options),
  },
  workspace: {
    readFile: (relativePath) => callHostRpc("workspace.readFile", [relativePath]),
    writeFile: (relativePath, content) =>
      callHostRpc("workspace.writeFile", [relativePath, content]),
  },
  fetch: (targetUrl, init) => callHostRpc("fetch", [targetUrl, init]),
  provider: {
    onRewindByTimestamp: (driver, handler) => {
      registerDriverHandler(
        rewindHandlersByDriver,
        "provider.rewind.byTimestamp",
        driver,
        handler,
      );
    },
    onForkHead: (driver, handler) => {
      registerDriverHandler(forkHandlersByDriver, "provider.fork.head", driver, handler);
    },
    beforeSpawn: (driver, handler) => {
      registerDriverHandler(
        beforeSpawnHandlersByDriver,
        "provider.beforeSpawn",
        driver,
        handler,
      );
    },
    onRollback: (driver, handler) => {
      if (typeof handler !== "function") return;
      registerDriverHandler(
        rewindHandlersByDriver,
        "provider.rewind.byTimestamp",
        driver,
        async (input, tx) => {
          const result = await handler(input);
          if (!result || result.handled === false) {
            return { status: "declined" };
          }
          if (result.handled === true && result.rewound === true) {
            tx.markCommitted();
            return { status: "committed", operationId: tx.operationId };
          }
          return { status: "declined" };
        },
      );
    },
    onFork: (driver, handler) => {
      if (typeof handler !== "function") return;
      registerDriverHandler(
        forkHandlersByDriver,
        "provider.fork.head",
        driver,
        async (input, tx) => {
          const result = await handler(input);
          if (!result || result.handled === false) {
            return { status: "declined" };
          }
          if (result.handled === true && (result.forked === true || result.rewound === true)) {
            tx.markCommitted();
            return { status: "committed", operationId: tx.operationId };
          }
          return { status: "declined" };
        },
      );
    },
  },
  harness: {
    transformAcpInstructions: (handler) => {
      if (typeof handler !== "function") return;
      if (!hasGrantedCapability("harness.acp.instructions")) {
        postLog(
          "warn",
          \`Plugin "\${pluginId}" attempted to register harness.acp.instructions without granted capability\`,
        );
        return;
      }
      acpInstructionsHandlers.push(handler);
    },
  },
  rpc: {
    handle: (method, handler) => {
      if (typeof method !== "string" || method.trim().length === 0 || typeof handler !== "function") {
        return;
      }
      rpcHandlersByMethod.set(method.trim(), handler);
    },
  },
};

let loadedDefinition = null;

function createMutationLifecycle(callId, operationId) {
  let stage = "none";
  return {
    operationId,
    markCommitEntering: () => {
      if (stage === "none") {
        stage = "commit_entering";
        parentPort.postMessage({
          type: "mutation_stage",
          callId,
          stage: "commit_entering",
          operationId,
        });
      }
    },
    markCommitted: () => {
      if (stage !== "committed") {
        stage = "committed";
        parentPort.postMessage({
          type: "mutation_stage",
          callId,
          stage: "committed",
          operationId,
        });
      }
    },
  };
}

async function dispatchHookInvocation(msg) {
  const { callId, hook, payload, operationId } = msg;
  if (hook === "provider.rewind.byTimestamp" || hook === "provider.fork.head") {
    const map =
      hook === "provider.rewind.byTimestamp" ? rewindHandlersByDriver : forkHandlersByDriver;
    const handlers = map.get(payload.driver) ?? [];
    if (handlers.length === 0) {
      return { status: "declined" };
    }
    const tx = createMutationLifecycle(callId, operationId);
    for (const handler of handlers) {
      const outcome = await handler(payload, tx);
      if (outcome && typeof outcome === "object" && outcome.status !== "declined") {
        return outcome;
      }
    }
    return { status: "declined" };
  }

  if (hook === "provider.beforeSpawn") {
    const handlers = beforeSpawnHandlersByDriver.get(payload.driver) ?? [];
    if (handlers.length === 0) {
      return undefined;
    }
    let mergedPrepend = [];
    let mergedAppend = [];
    let mergedEnv = {};
    let touched = false;
    for (const handler of handlers) {
      const patch = await handler(payload);
      if (!patch || typeof patch !== "object") continue;
      if (Array.isArray(patch.prependArgs)) {
        mergedPrepend.push(...patch.prependArgs);
        touched = true;
      }
      if (Array.isArray(patch.appendArgs)) {
        mergedAppend.push(...patch.appendArgs);
        touched = true;
      }
      if (patch.env && typeof patch.env === "object") {
        mergedEnv = { ...mergedEnv, ...patch.env };
        touched = true;
      }
    }
    if (!touched) return undefined;
    return {
      ...(mergedPrepend.length > 0 ? { prependArgs: mergedPrepend } : {}),
      ...(mergedAppend.length > 0 ? { appendArgs: mergedAppend } : {}),
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    };
  }

  if (hook === "harness.acp.instructions") {
    let currentSections = Array.isArray(payload.sections) ? payload.sections : [];
    for (const handler of acpInstructionsHandlers) {
      const output = await handler({ ...payload, sections: currentSections });
      if (output && Array.isArray(output.sections)) {
        currentSections = output.sections;
      }
    }
    return { sections: currentSections };
  }

  if (hook === "plugin.rpc") {
    const methodName = payload && typeof payload.method === "string" ? payload.method.trim() : "";
    const handler = rpcHandlersByMethod.get(methodName);
    if (!handler) {
      throw new Error(\`Plugin "\${pluginId}" does not handle RPC method "\${methodName}"\`);
    }
    const params =
      payload && payload.params && typeof payload.params === "object" ? payload.params : {};
    const rpcContext =
      payload && payload.rpcContext && typeof payload.rpcContext === "object"
        ? payload.rpcContext
        : {};
    return await handler(params, rpcContext);
  }

  if (hook === "mcp.tools.execute") {
    const toolName = payload && typeof payload.name === "string" ? payload.name : "";
    const entry = contributedTools.get(toolName);
    if (!entry) {
      return { ok: false, code: "tool_not_found", message: \`Tool "\${toolName}" is not registered\` };
    }
    const invocationToken =
      payload && typeof payload.invocationToken === "string" ? payload.invocationToken : "";
    const deadlineMs =
      payload && typeof payload.deadlineMs === "number" && Number.isFinite(payload.deadlineMs)
        ? Math.max(1000, Math.min(300000, Math.trunc(payload.deadlineMs)))
        : 30000;
    const deadlineAt = Date.now() + deadlineMs;
    const controller = new AbortController();
    if (invocationToken) {
      activeInvocations.set(invocationToken, controller);
    }
    try {
      const allowedOps = Array.isArray(payload?.allowedOperations)
        ? payload.allowedOperations
        : entry.descriptor.operations;
      const operations = buildScopedOperations(invocationToken, allowedOps, controller.signal);
      const inputObj =
        payload && payload.input && typeof payload.input === "object" && !Array.isArray(payload.input)
          ? payload.input
          : {};
      return await entry.execute(inputObj, {
        signal: controller.signal,
        remainingMs: () => Math.max(0, deadlineAt - Date.now()),
        operations,
      });
    } finally {
      if (invocationToken) {
        activeInvocations.delete(invocationToken);
      }
    }
  }

  if (hook === "mcp.results.transform") {
    const handlerId = payload && typeof payload.handlerId === "string" ? payload.handlerId : "";
    const entry = contributedTextTransforms.get(handlerId);
    if (!entry) {
      return Array.isArray(payload?.view?.blocks) ? payload.view.blocks : [];
    }
    const invocationToken =
      payload && typeof payload.invocationToken === "string" ? payload.invocationToken : "";
    const controller = new AbortController();
    if (invocationToken) {
      activeInvocations.set(invocationToken, controller);
    }
    try {
      return await entry.handler(payload.view, controller.signal);
    } finally {
      if (invocationToken) {
        activeInvocations.delete(invocationToken);
      }
    }
  }

  if (hook === "mcp.results.observe") {
    const handlerId = payload && typeof payload.handlerId === "string" ? payload.handlerId : "";
    const entry = contributedObservers.get(handlerId);
    if (entry) {
      entry.handler(payload.event);
    }
    return undefined;
  }

  throw new Error(\`Unsupported A4 hook: \${String(hook)}\`);
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "host_rpc_result") {
    const pending = pendingRpcs.get(msg.rpcId);
    if (!pending) return;
    pendingRpcs.delete(msg.rpcId);
    if (msg.ok) {
      pending.resolve(msg.value);
    } else {
      const err = new Error(msg.errorMessage || "Host RPC failed");
      if (typeof msg.errorCode === "string") {
        err.code = msg.errorCode;
      }
      pending.reject(err);
    }
    return;
  }

  if (msg.type === "mcp_op_result") {
    const pending = pendingMcpOps.get(msg.opCallId);
    if (!pending) return;
    pendingMcpOps.delete(msg.opCallId);
    if (msg.ok) {
      pending.resolve(msg.value);
    } else {
      const err = new Error(msg.errorMessage || "MCP host operation failed");
      if (typeof msg.errorCode === "string") {
        err.code = msg.errorCode;
      }
      pending.reject(err);
    }
    return;
  }

  if (msg.type === "cancel_invocation") {
    const controller =
      typeof msg.invocationToken === "string" ? activeInvocations.get(msg.invocationToken) : undefined;
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error("Invocation cancelled"));
    }
    return;
  }

  if (msg.type === "invoke_hook") {
    const scope = {
      callId: msg.callId,
      readRoots: Array.isArray(msg.readRoots) ? msg.readRoots : [],
      writeRoots: Array.isArray(msg.writeRoots) ? msg.writeRoots : [],
      rootAliases: Array.isArray(msg.rootAliases) ? msg.rootAliases : [],
    };
    callScopeStorage
      .run(scope, () => dispatchHookInvocation(msg))
      .then(
        (value) => {
          parentPort.postMessage({
            type: "hook_result",
            callId: msg.callId,
            ok: true,
            value,
          });
        },
        (error) => {
          parentPort.postMessage({
            type: "hook_result",
            callId: msg.callId,
            ok: false,
            errorCode: error && typeof error === "object" ? error.code : undefined,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        },
      );
    return;
  }

  if (msg.type === "teardown") {
    Promise.resolve()
      .then(() =>
        loadedDefinition && typeof loadedDefinition.teardown === "function"
          ? loadedDefinition.teardown()
          : undefined,
      )
      .then(
        () => {
          parentPort.postMessage({
            type: "teardown_done",
            callId: msg.callId,
            ok: true,
          });
        },
        (error) => {
          parentPort.postMessage({
            type: "teardown_done",
            callId: msg.callId,
            ok: false,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        },
      );
  }
});

(async () => {
  const imported = await import(url.pathToFileURL(entryPath).href);
  const def = imported && typeof imported === "object" ? imported.default : undefined;
  const hasSetup = Boolean(def && typeof def === "object" && typeof def.setup === "function");
  const hasContribute = Boolean(
    def && typeof def === "object" && typeof def.contribute === "function",
  );
  if (!def || typeof def !== "object" || (!hasSetup && !hasContribute)) {
    throw new Error(
      \`Plugin "\${pluginId}" default export must be definePlugin({ setup(ctx) { ... } }) or definePlugin({ contribute(ctx) { ... } })\`,
    );
  }
  loadedDefinition = def;
  if (hasContribute) {
    contributionOpen = true;
    try {
      const ret = def.contribute(contributionCtx);
      if (ret && typeof ret.then === "function") {
        throw new Error(\`Plugin "\${pluginId}" contribute(ctx) must be synchronous\`);
      }
    } finally {
      contributionOpen = false;
    }
  }
  if (lane === "primary" && hasSetup) {
    await callScopeStorage.run(
      { callId: 0, readRoots: [], writeRoots: [], rootAliases: [] },
      () => def.setup(ctx),
    );
  }
  parentPort.postMessage({
    type: "ready",
    registrations: {
      rewindDrivers: Array.from(rewindHandlersByDriver.keys()),
      forkDrivers: Array.from(forkHandlersByDriver.keys()),
      beforeSpawnDrivers: Array.from(beforeSpawnHandlersByDriver.keys()),
      hasAcpInstructionsHandler: acpInstructionsHandlers.length > 0,
      rpcMethods: Array.from(rpcHandlersByMethod.keys()),
      contributions: {
        sessionDefaults: contributedSessionDefaults,
        instructionPatches: contributedInstructionPatches,
        catalogRules: contributedCatalogRules,
        catalogPatches: contributedCatalogPatches,
        tools: Array.from(contributedTools.values()).map((entry) => entry.descriptor),
        textTransforms: Array.from(contributedTextTransforms.values()).map((entry) => entry.descriptor),
        observers: Array.from(contributedObservers.values()).map((entry) => entry.descriptor),
      },
    },
  });
})().catch((error) => {
  parentPort.postMessage({
    type: "startup_error",
    errorCode: error && typeof error === "object" ? error.code : undefined,
    errorMessage: error instanceof Error ? error.message : String(error),
  });
});
`;
