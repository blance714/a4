import type { A4UiMutationOp } from "./protocol";

export type A4RemoteTreeNode =
  | {
      readonly kind: "element";
      readonly id: number;
      readonly tag: string;
      readonly props: Readonly<Record<string, unknown>>;
      readonly childIds: ReadonlyArray<number>;
      readonly hidden: boolean;
    }
  | {
      readonly kind: "text";
      readonly id: number;
      readonly text: string;
      readonly hidden: boolean;
    };

export interface A4RemoteTreeState {
  readonly rootChildIds: ReadonlyArray<number>;
  readonly nodes: Readonly<Record<number, A4RemoteTreeNode>>;
}

export const EMPTY_A4_REMOTE_TREE: A4RemoteTreeState = {
  rootChildIds: [],
  nodes: {},
};

function collectSubtreeIds(
  nodes: Readonly<Record<number, A4RemoteTreeNode>>,
  rootId: number,
  acc: number[],
): void {
  acc.push(rootId);
  const node = nodes[rootId];
  if (node && node.kind === "element") {
    for (const childId of node.childIds) {
      collectSubtreeIds(nodes, childId, acc);
    }
  }
}

export function applyA4UiMutationOps(
  prev: A4RemoteTreeState,
  ops: ReadonlyArray<A4UiMutationOp>,
): A4RemoteTreeState {
  if (ops.length === 0) return prev;

  let rootChildIds = [...prev.rootChildIds];
  const nodes: Record<number, A4RemoteTreeNode> = { ...prev.nodes };

  const updateElementChildren = (
    parentId: number,
    updater: (current: ReadonlyArray<number>) => ReadonlyArray<number>,
  ) => {
    if (parentId === 0) {
      rootChildIds = [...updater(rootChildIds)];
      return;
    }
    const parent = nodes[parentId];
    if (!parent || parent.kind !== "element") return;
    nodes[parentId] = {
      ...parent,
      childIds: updater(parent.childIds),
    };
  };

  for (const op of ops) {
    switch (op.op) {
      case "create": {
        nodes[op.id] = {
          kind: "element",
          id: op.id,
          tag: op.tag,
          props: { ...op.props },
          childIds: [],
          hidden: false,
        };
        break;
      }
      case "text": {
        nodes[op.id] = {
          kind: "text",
          id: op.id,
          text: op.text,
          hidden: false,
        };
        break;
      }
      case "update": {
        const existing = nodes[op.id];
        if (!existing || existing.kind !== "element") break;
        const nextProps: Record<string, unknown> = { ...existing.props };
        for (const removed of op.removedKeys) {
          delete nextProps[removed];
        }
        for (const [k, v] of Object.entries(op.props)) {
          nextProps[k] = v;
        }
        nodes[op.id] = {
          ...existing,
          props: nextProps,
        };
        break;
      }
      case "updateText": {
        const existing = nodes[op.id];
        if (!existing || existing.kind !== "text") break;
        nodes[op.id] = {
          ...existing,
          text: op.text,
        };
        break;
      }
      case "append": {
        updateElementChildren(op.parentId, (current) => {
          const without = current.filter((id) => id !== op.childId);
          return [...without, op.childId];
        });
        break;
      }
      case "insertBefore": {
        updateElementChildren(op.parentId, (current) => {
          const without = current.filter((id) => id !== op.childId);
          const idx = without.indexOf(op.beforeId);
          if (idx === -1) return [...without, op.childId];
          return [...without.slice(0, idx), op.childId, ...without.slice(idx)];
        });
        break;
      }
      case "remove": {
        updateElementChildren(op.parentId, (current) => current.filter((id) => id !== op.childId));
        const toDelete: number[] = [];
        collectSubtreeIds(nodes, op.childId, toDelete);
        for (const delId of toDelete) {
          delete nodes[delId];
        }
        break;
      }
      case "hide": {
        const existing = nodes[op.id];
        if (!existing) break;
        nodes[op.id] = {
          ...existing,
          hidden: op.hidden,
        };
        break;
      }
    }
  }

  return {
    rootChildIds,
    nodes,
  };
}
