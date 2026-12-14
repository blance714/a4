import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowUpIcon,
  BotIcon,
  BoxIcon,
  BracesIcon,
  BrainIcon,
  BugIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CodeIcon,
  CopyIcon,
  CornerDownLeftIcon,
  CpuIcon,
  DatabaseIcon,
  DownloadIcon,
  EyeIcon,
  FileTextIcon,
  FilterIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  HistoryIcon,
  InfoIcon,
  LayersIcon,
  ListFilterIcon,
  LoaderIcon,
  LockIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  Trash2Icon,
  UserIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import * as React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";

import { A4_WORKER_RUNTIME_GLOBAL, type A4UiAllowedModuleId } from "./moduleRewrite";
import type {
  A4PanelRuntimeContext,
  A4UiHostToWorkerMessage,
  A4UiWorkerToHostMessage,
} from "./protocol";
import { createA4WorkerReconciler, type A4WorkerReconcilerInstance } from "./reconciler";
import * as A4UiSdk from "./sdkRuntime";

const curatedLucideIcons: Readonly<Record<string, unknown>> = Object.freeze({
  ActivityIcon,
  AlertTriangleIcon,
  ArrowUpIcon,
  BotIcon,
  BoxIcon,
  BracesIcon,
  BrainIcon,
  BugIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CodeIcon,
  CopyIcon,
  CornerDownLeftIcon,
  CpuIcon,
  DatabaseIcon,
  DownloadIcon,
  EyeIcon,
  FileTextIcon,
  FilterIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  HistoryIcon,
  InfoIcon,
  LayersIcon,
  ListFilterIcon,
  LoaderIcon,
  LockIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  Trash2Icon,
  UserIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
});

const lucideModuleProxy = new Proxy(curatedLucideIcons, {
  get(target, prop, receiver) {
    if (Reflect.has(target, prop)) {
      return Reflect.get(target, prop, receiver);
    }
    if (typeof prop === "string" && /^[A-Z]/u.test(prop)) {
      return BoxIcon;
    }
    return undefined;
  },
});

const workerModules: Readonly<Record<A4UiAllowedModuleId, unknown>> = Object.freeze({
  react: Object.freeze({ ...React, default: React }),
  "react/jsx-runtime": Object.freeze({ ...ReactJsxRuntime, default: ReactJsxRuntime }),
  "react/jsx-dev-runtime": Object.freeze({ ...ReactJsxRuntime, default: ReactJsxRuntime }),
  "@a4/ui": A4UiSdk,
  "lucide-react": lucideModuleProxy,
});

function postToHost(message: A4UiWorkerToHostMessage): void {
  (
    globalThis as unknown as { postMessage: (msg: unknown, transfer: Transferable[]) => void }
  ).postMessage(message, []);
}

function reportWorkerError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  postToHost({
    type: "runtime_error",
    message,
    ...(stack === undefined ? {} : { stack }),
  });
}

function installHelpfulSandboxTraps(): void {
  const blockedNetworkGlobals = [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "BroadcastChannel",
    "Worker",
    "SharedWorker",
    "importScripts",
    "indexedDB",
    "caches",
  ] as const;

  for (const key of blockedNetworkGlobals) {
    try {
      Reflect.defineProperty(globalThis, key, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    } catch {
      // Ignore non-configurable worker properties.
    }
  }

  const defineHelpfulTrap = (target: object, prop: string, hint: string) => {
    try {
      Reflect.defineProperty(target, prop, {
        get() {
          throw new Error(`[A4 UI] "${prop}" is unavailable in the Web Worker sandbox. ${hint}`);
        },
        configurable: false,
      });
    } catch {
      // Ignore non-configurable properties.
    }
  };

  defineHelpfulTrap(
    globalThis,
    "window",
    "Use @a4/ui components, usePanelContext(), or usePluginRpc() instead.",
  );
  defineHelpfulTrap(
    globalThis,
    "document",
    "Render @a4/ui components (<Box>, <Text>, <Input ref={...}>) instead of touching DOM nodes.",
  );
  defineHelpfulTrap(
    globalThis,
    "localStorage",
    "Persist plugin data through your backend worker's ctx.storage via usePluginRpc().",
  );
  if (typeof globalThis.navigator === "object" && globalThis.navigator !== null) {
    defineHelpfulTrap(
      globalThis.navigator,
      "clipboard",
      'Import { copyText, CopyButton } from "@a4/ui" instead.',
    );
  }
}

let nextCallId = 1;
const pendingRpcCalls = new Map<
  number,
  { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void }
>();
const pendingClipboardCalls = new Map<
  number,
  { readonly resolve: () => void; readonly reject: (err: Error) => void }
>();

const callRpc: A4UiSdk.A4PluginRpcCaller = <TResult = unknown>(
  method: string,
  params: Readonly<Record<string, unknown>> = {},
): Promise<TResult> =>
  new Promise<TResult>((resolve, reject) => {
    const callId = nextCallId++;
    pendingRpcCalls.set(callId, {
      resolve: (val) => resolve(val as TResult),
      reject,
    });
    postToHost({ type: "rpc_call", callId, method, params });
  });

const writeClipboard = (text: string): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const callId = nextCallId++;
    pendingClipboardCalls.set(callId, { resolve, reject });
    postToHost({ type: "clipboard_write", callId, text });
  });

A4UiSdk.setActiveWorkerClipboardWriter(writeClipboard);

let reconcilerInstance: A4WorkerReconcilerInstance | null = null;
let loadedPanelComponent: A4UiSdk.A4PanelComponent | null = null;
let latestContext: A4PanelRuntimeContext | null = null;

function ensureReconciler(): A4WorkerReconcilerInstance {
  if (reconcilerInstance !== null) return reconcilerInstance;
  reconcilerInstance = createA4WorkerReconciler({
    onCommit(ops) {
      postToHost({ type: "commit", ops });
    },
    onImperative(nodeId, command, arg) {
      postToHost({
        type: "imperative",
        nodeId,
        command,
        ...(arg === undefined ? {} : { arg }),
      });
    },
    onError(error) {
      reportWorkerError(error);
    },
  });
  return reconcilerInstance;
}

function renderCurrentTree(): void {
  if (!loadedPanelComponent || !latestContext) return;
  const reconciler = ensureReconciler();
  const services: A4UiSdk.A4WorkerBridgeServices = {
    context: latestContext,
    callRpc,
    copyText: writeClipboard,
  };
  reconciler.render(
    React.createElement(
      A4UiSdk.A4WorkerBridgeContext.Provider,
      { value: services },
      React.createElement(loadedPanelComponent, {}),
    ),
  );
}

function getModule(moduleId: string): unknown {
  if (!Object.hasOwn(workerModules, moduleId)) {
    throw new Error(`[A4 UI] Module "${moduleId}" is not available in the Web Worker sandbox.`);
  }
  return workerModules[moduleId as A4UiAllowedModuleId];
}

function bootPanel(explicitDefault: unknown): void {
  const candidate =
    typeof explicitDefault === "function"
      ? explicitDefault
      : A4UiSdk.getLastDefinedPanelComponent();

  if (typeof candidate !== "function") {
    reportWorkerError(
      new Error(
        "[A4 UI] Plugin panel uiEntry must default-export a React component via `export default definePanel(MyPanel)`.",
      ),
    );
    return;
  }

  loadedPanelComponent = candidate as A4UiSdk.A4PanelComponent;
  postToHost({ type: "ready" });
  renderCurrentTree();
}

Reflect.defineProperty(globalThis, A4_WORKER_RUNTIME_GLOBAL, {
  value: Object.freeze({ getModule, bootPanel }),
  writable: false,
  configurable: false,
});

globalThis.addEventListener("error", (event: ErrorEvent) => {
  event.preventDefault();
  reportWorkerError(event.error ?? new Error(event.message || "Plugin UI worker error"));
});

globalThis.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
  event.preventDefault();
  reportWorkerError(event.reason ?? new Error("Unhandled promise rejection in plugin UI worker"));
});

globalThis.addEventListener("message", (event: MessageEvent<A4UiHostToWorkerMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "init":
    case "context_update": {
      latestContext = msg.context;
      renderCurrentTree();
      break;
    }
    case "event": {
      reconcilerInstance?.dispatchEvent(msg.nodeId, msg.propName, msg.payload);
      break;
    }
    case "rpc_result": {
      const pending = pendingRpcCalls.get(msg.callId);
      if (!pending) break;
      pendingRpcCalls.delete(msg.callId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error ?? "Plugin RPC call failed"));
      }
      break;
    }
    case "clipboard_result": {
      const pending = pendingClipboardCalls.get(msg.callId);
      if (!pending) break;
      pendingClipboardCalls.delete(msg.callId);
      if (msg.ok) {
        pending.resolve();
      } else {
        pending.reject(new Error(msg.error ?? "Clipboard write failed"));
      }
      break;
    }
  }
});

// Lock down network & DOM globals immediately before the importing plugin module evaluates.
installHelpfulSandboxTraps();
