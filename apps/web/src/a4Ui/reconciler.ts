import type { ReactNode } from "react";
import createReconciler, { type HostConfig } from "react-reconciler";
import { DefaultEventPriority } from "react-reconciler/constants";

import {
  A4_ALLOWED_SVG_TAGS,
  A4_SEMANTIC_TAGS,
  sanitizeSvgClassName,
  type A4UiImperativeCommand,
  type A4UiMutationOp,
} from "./protocol";

export interface A4WorkerNodePublicHandle {
  readonly __a4NodeId: number;
  readonly tag: string;
  readonly sendCommand: (command: A4UiImperativeCommand, arg?: string) => void;
}

interface WorkerNodeInstance {
  readonly id: number;
  readonly tag: string;
  props: Record<string, unknown>;
  handlers: Map<string, (payload?: Readonly<Record<string, unknown>>) => void>;
  children: Array<WorkerNodeInstance | WorkerTextInstance>;
  publicHandle: A4WorkerNodePublicHandle;
}

interface WorkerTextInstance {
  readonly id: number;
  readonly isText: true;
  text: string;
}

interface WorkerRootContainer {
  children: Array<WorkerNodeInstance | WorkerTextInstance>;
}

const RAW_HTML_HINT_MAP: Readonly<Record<string, string>> = {
  div: "<Box>",
  section: "<Box>",
  header: "<Box>",
  footer: "<Box>",
  main: "<Box>",
  span: "<Text>",
  p: "<Text>",
  code: '<Text font="mono"> or <CodeBlock>',
  pre: "<CodeBlock>",
  button: "<Button>",
  input: "<Input>",
  hr: "<Separator>",
};

function assertAllowedHostTag(tag: string): void {
  if (A4_SEMANTIC_TAGS.has(tag) || A4_ALLOWED_SVG_TAGS.has(tag)) {
    return;
  }
  const suggestion = RAW_HTML_HINT_MAP[tag.toLowerCase()];
  if (suggestion) {
    throw new Error(
      `[A4 UI] Raw HTML element <${tag}> is not allowed in sandboxed plugin panels. Use ${suggestion} from "@a4/ui" instead so your panel matches T3's theme.`,
    );
  }
  throw new Error(
    `[A4 UI] Unsupported host element <${tag}>. Only @a4/ui components and static <svg> icon elements are permitted.`,
  );
}

const ALLOWED_SVG_ATTRS = new Set([
  "xmlns",
  "viewBox",
  "width",
  "height",
  "fill",
  "stroke",
  "strokeWidth",
  "strokeLinecap",
  "strokeLinejoin",
  "strokeDasharray",
  "strokeDashoffset",
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "points",
  "transform",
  "opacity",
  "fillRule",
  "clipRule",
  "aria-hidden",
  "focusable",
]);

function serializeHostProps(
  tag: string,
  rawProps: Readonly<Record<string, unknown>>,
  handlers: Map<string, (payload?: Readonly<Record<string, unknown>>) => void>,
): Record<string, unknown> {
  handlers.clear();
  const out: Record<string, unknown> = {};
  const isSvg = A4_ALLOWED_SVG_TAGS.has(tag);

  for (const [key, value] of Object.entries(rawProps)) {
    if (key === "children" || key === "key" || key === "ref") {
      continue;
    }
    if (value === undefined) {
      continue;
    }
    if (typeof value === "function") {
      if (!isSvg && key.startsWith("on")) {
        handlers.set(key, value as (payload?: Readonly<Record<string, unknown>>) => void);
        out[`__has_${key}`] = true;
      }
      continue;
    }
    if (isSvg) {
      if (key === "className") {
        const clean = sanitizeSvgClassName(value);
        if (clean) out.className = clean;
      } else if (
        ALLOWED_SVG_ATTRS.has(key) &&
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      ) {
        out[key] = value;
      }
      continue;
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      Array.isArray(value) ||
      typeof value === "object"
    ) {
      if (
        typeof value === "object" &&
        value !== null &&
        "$$typeof" in (value as Record<string, unknown>)
      ) {
        throw new Error(
          `[A4 UI] Prop "${key}" on <${tag}> contains a raw React element. Wrap JSX props using @a4/ui components (such as <Tooltip label={...}> or <Alert title={...}>) which automatically convert JSX props into virtual slots.`,
        );
      }
      out[key] = value;
    }
  }

  return out;
}

function shallowValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export interface A4WorkerReconcilerOptions {
  readonly onCommit: (ops: ReadonlyArray<A4UiMutationOp>) => void;
  readonly onImperative: (nodeId: number, command: A4UiImperativeCommand, arg?: string) => void;
  readonly onError?: (error: unknown) => void;
}

export interface A4WorkerReconcilerInstance {
  readonly render: (element: ReactNode) => void;
  readonly dispatchEvent: (
    nodeId: number,
    propName: string,
    payload?: Readonly<Record<string, unknown>>,
  ) => void;
  readonly unmount: () => void;
}

export function createA4WorkerReconciler(
  options: A4WorkerReconcilerOptions,
): A4WorkerReconcilerInstance {
  let nextNodeId = 1;
  let currentUpdatePriority = DefaultEventPriority;
  const liveNodes = new Map<number, WorkerNodeInstance>();
  let pendingOps: A4UiMutationOp[] = [];
  const emptyContext = {};

  const pushOp = (op: A4UiMutationOp) => {
    pendingOps.push(op);
  };

  const removeSubtreeFromMap = (node: WorkerNodeInstance | WorkerTextInstance) => {
    if ("isText" in node) return;
    liveNodes.delete(node.id);
    for (const child of node.children) {
      removeSubtreeFromMap(child);
    }
  };

  type A4HostConfig = HostConfig<
    string,
    Record<string, unknown>,
    WorkerRootContainer,
    WorkerNodeInstance,
    WorkerTextInstance,
    never,
    WorkerNodeInstance | WorkerTextInstance,
    never,
    never,
    A4WorkerNodePublicHandle,
    Record<string, never>,
    never,
    ReturnType<typeof setTimeout>,
    -1,
    null,
    undefined,
    null,
    never,
    never,
    never
  >;

  const hostConfig: A4HostConfig = {
    supportsMutation: true,
    supportsPersistence: false,
    supportsHydration: false,
    supportsMicrotasks: true,
    isPrimaryRenderer: true,

    createInstance(tag, rawProps) {
      assertAllowedHostTag(tag);
      const id = nextNodeId++;
      const handlers = new Map<string, (payload?: Readonly<Record<string, unknown>>) => void>();
      const props = serializeHostProps(tag, rawProps, handlers);
      const publicHandle: A4WorkerNodePublicHandle = {
        __a4NodeId: id,
        tag,
        sendCommand(command, arg) {
          options.onImperative(id, command, arg);
        },
      };
      const instance: WorkerNodeInstance = {
        id,
        tag,
        props,
        handlers,
        children: [],
        publicHandle,
      };
      liveNodes.set(id, instance);
      pushOp({ op: "create", id, tag, props });
      return instance;
    },

    createTextInstance(text) {
      const id = nextNodeId++;
      pushOp({ op: "text", id, text });
      return { id, isText: true, text };
    },

    shouldSetTextContent() {
      return false;
    },

    resetTextContent() {},

    commitTextUpdate(textInstance, _oldText, newText) {
      if (textInstance.text === newText) return;
      textInstance.text = newText;
      pushOp({ op: "updateText", id: textInstance.id, text: newText });
    },

    appendInitialChild(parentInstance, child) {
      parentInstance.children.push(child);
      pushOp({ op: "append", parentId: parentInstance.id, childId: child.id });
    },

    appendChild(parentInstance, child) {
      const existingIdx = parentInstance.children.indexOf(child);
      if (existingIdx !== -1) {
        parentInstance.children.splice(existingIdx, 1);
      }
      parentInstance.children.push(child);
      pushOp({ op: "append", parentId: parentInstance.id, childId: child.id });
    },

    appendChildToContainer(container, child) {
      const existingIdx = container.children.indexOf(child);
      if (existingIdx !== -1) {
        container.children.splice(existingIdx, 1);
      }
      container.children.push(child);
      pushOp({ op: "append", parentId: 0, childId: child.id });
    },

    insertBefore(parentInstance, child, beforeChild) {
      const existingIdx = parentInstance.children.indexOf(child);
      if (existingIdx !== -1) {
        parentInstance.children.splice(existingIdx, 1);
      }
      const beforeIdx = parentInstance.children.indexOf(beforeChild);
      if (beforeIdx === -1) {
        parentInstance.children.push(child);
      } else {
        parentInstance.children.splice(beforeIdx, 0, child);
      }
      pushOp({
        op: "insertBefore",
        parentId: parentInstance.id,
        childId: child.id,
        beforeId: beforeChild.id,
      });
    },

    insertInContainerBefore(container, child, beforeChild) {
      const existingIdx = container.children.indexOf(child);
      if (existingIdx !== -1) {
        container.children.splice(existingIdx, 1);
      }
      const beforeIdx = container.children.indexOf(beforeChild);
      if (beforeIdx === -1) {
        container.children.push(child);
      } else {
        container.children.splice(beforeIdx, 0, child);
      }
      pushOp({
        op: "insertBefore",
        parentId: 0,
        childId: child.id,
        beforeId: beforeChild.id,
      });
    },

    removeChild(parentInstance, child) {
      const idx = parentInstance.children.indexOf(child);
      if (idx !== -1) {
        parentInstance.children.splice(idx, 1);
      }
      removeSubtreeFromMap(child);
      pushOp({ op: "remove", parentId: parentInstance.id, childId: child.id });
    },

    removeChildFromContainer(container, child) {
      const idx = container.children.indexOf(child);
      if (idx !== -1) {
        container.children.splice(idx, 1);
      }
      removeSubtreeFromMap(child);
      pushOp({ op: "remove", parentId: 0, childId: child.id });
    },

    detachDeletedInstance(instance) {
      instance.handlers.clear();
      liveNodes.delete(instance.id);
    },

    clearContainer(container) {
      for (const child of container.children) {
        removeSubtreeFromMap(child);
        pushOp({ op: "remove", parentId: 0, childId: child.id });
      }
      container.children = [];
    },

    finalizeInitialChildren() {
      return false;
    },

    getRootHostContext() {
      return emptyContext;
    },

    getChildHostContext(parentHostContext) {
      return parentHostContext;
    },

    getPublicInstance(instance) {
      if ("isText" in instance) {
        return {
          __a4NodeId: instance.id,
          tag: "#text",
          sendCommand() {},
        };
      }
      return instance.publicHandle;
    },

    prepareForCommit() {
      return null;
    },

    resetAfterCommit() {
      if (pendingOps.length > 0) {
        const batch = pendingOps;
        pendingOps = [];
        options.onCommit(batch);
      }
    },

    commitUpdate(instance, tag, _oldRawProps, newRawProps) {
      const nextSerialized = serializeHostProps(tag, newRawProps, instance.handlers);
      const prevSerialized = instance.props;
      const changed: Record<string, unknown> = {};
      const removedKeys: string[] = [];

      for (const key of Object.keys(prevSerialized)) {
        if (!(key in nextSerialized)) {
          removedKeys.push(key);
        }
      }
      for (const [key, val] of Object.entries(nextSerialized)) {
        if (!shallowValueEqual(prevSerialized[key], val)) {
          changed[key] = val;
        }
      }

      instance.props = nextSerialized;
      if (Object.keys(changed).length > 0 || removedKeys.length > 0) {
        pushOp({ op: "update", id: instance.id, props: changed, removedKeys });
      }
    },

    hideInstance(instance) {
      pushOp({ op: "hide", id: instance.id, hidden: true });
    },

    unhideInstance(instance) {
      pushOp({ op: "hide", id: instance.id, hidden: false });
    },

    hideTextInstance(textInstance) {
      pushOp({ op: "hide", id: textInstance.id, hidden: true });
    },

    unhideTextInstance(textInstance) {
      pushOp({ op: "hide", id: textInstance.id, hidden: false });
    },

    preparePortalMount() {},

    scheduleTimeout(fn, delay) {
      return setTimeout(fn, delay ?? 0);
    },

    cancelTimeout(id) {
      clearTimeout(id);
    },

    noTimeout: -1,

    setCurrentUpdatePriority(priority) {
      currentUpdatePriority = priority;
    },

    getCurrentUpdatePriority() {
      return currentUpdatePriority;
    },

    resolveUpdatePriority() {
      return currentUpdatePriority;
    },

    scheduleMicrotask(fn) {
      globalThis.queueMicrotask(fn);
    },

    shouldAttemptEagerTransition() {
      return false;
    },

    trackSchedulerEvent() {},

    resolveEventTimeStamp() {
      return performance.now();
    },

    resolveEventType() {
      return null;
    },

    requestPostPaintCallback() {},

    maySuspendCommit() {
      return false;
    },

    preloadInstance() {
      return false;
    },

    startSuspendingCommit() {},

    suspendInstance() {},

    suspendOnActiveViewTransition() {},

    waitForCommitToBeReady() {
      return null;
    },

    getInstanceFromNode() {
      return null;
    },

    beforeActiveInstanceBlur() {},

    afterActiveInstanceBlur() {},

    prepareScopeUpdate() {},

    getInstanceFromScope() {
      return null;
    },

    resetFormInstance() {},

    NotPendingTransition: null,

    HostTransitionContext: {
      $$typeof: Symbol.for("react.context"),
      // @ts-expect-error React 19 reconciler transition context placeholder
      Provider: null,
      // @ts-expect-error React 19 reconciler transition context placeholder
      Consumer: null,
      _currentValue: null,
      _currentValue2: null,
      _threadCount: 0,
    },
  };

  const reconciler = createReconciler(hostConfig);

  const rootContainer: WorkerRootContainer = { children: [] };
  const reportError = (error: unknown) => {
    options.onError?.(error);
  };

  const fiberRoot = reconciler.createContainer(
    rootContainer,
    1,
    null,
    false,
    false,
    "a4-ui-",
    reportError,
    reportError,
    reportError,
    () => {},
    null,
  );

  return {
    render(element) {
      reconciler.updateContainerSync(element, fiberRoot, null, null);
      reconciler.flushSyncWork();
      reconciler.flushPassiveEffects();
    },
    dispatchEvent(nodeId, propName, payload) {
      const node = liveNodes.get(nodeId);
      const handler = node?.handlers.get(propName);
      if (!handler) return;
      reconciler.flushSyncFromReconciler(() => {
        handler(payload);
      });
      reconciler.flushSyncWork();
      reconciler.flushPassiveEffects();
    },
    unmount() {
      reconciler.updateContainerSync(null, fiberRoot, null, null);
      reconciler.flushSyncWork();
      reconciler.flushPassiveEffects();
      liveNodes.clear();
    },
  };
}
