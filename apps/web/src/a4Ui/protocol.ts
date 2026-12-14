export type A4Tone =
  | "default"
  | "muted"
  | "subtle"
  | "success"
  | "info"
  | "warning"
  | "error"
  | "metric-input"
  | "metric-output"
  | "metric-hit"
  | "metric-anomaly";
export type A4SurfaceTone =
  | "none"
  | "muted"
  | "subtle"
  | "card"
  | "code"
  | "info"
  | "warning"
  | "warning-tint"
  | "error"
  | "metric-input"
  | "metric-output"
  | "metric-output-tint"
  | "metric-hit"
  | "metric-anomaly";
export type A4BorderSide = "none" | "all" | "top" | "bottom" | "left" | "left-thick- bottom";
export type A4TextSize = "sm" | "xs" | "2xs" | "3xs";
export type A4SpaceScale = 0 | 0.5 | 1 | 1.5 | 2 | 2.5 | 3 | 4 | 6 | 8;

export interface A4PanelRuntimeContext {
  readonly pluginId: string;
  readonly panelId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly isThreadActive: boolean;
  readonly visible: boolean;
}

export interface A4RulerMark {
  readonly itemId: string;
  readonly topPercent: number;
  readonly tone: "error" | "warning" | "compaction";
  readonly title: string;
  readonly label: string;
  readonly mergedCount: number;
}

export interface A4DiffLine {
  readonly id: string;
  readonly kind: "context" | "removed" | "added";
  readonly text: string;
}

export interface A4ProgressSegment {
  readonly key: string;
  readonly percent: number;
  readonly tone:
    | "neutral"
    | "success"
    | "info"
    | "warning"
    | "error"
    | "metric-input"
    | "metric-output"
    | "metric-hit"
    | "metric-anomaly";
}

export interface A4TabOption {
  readonly value: string;
  readonly label: string;
  readonly tone?: "default" | "error" | "metric-anomaly";
}

export const A4_SEMANTIC_TAGS = new Set([
  "a4-box",
  "a4-text",
  "a4-button",
  "a4-input",
  "a4-badge",
  "a4-tabs",
  "a4-separator",
  "a4-spinner",
  "a4-alert",
  "a4-tooltip",
  "a4-slot",
  "a4-scroll-area",
  "a4-copy-button",
  "a4-code-block",
  "a4-diff-block",
  "a4-progress-bar",
  "a4-overview-ruler",
]);

export const A4_ALLOWED_SVG_TAGS = new Set([
  "svg",
  "path",
  "circle",
  "rect",
  "line",
  "polyline",
  "polygon",
  "ellipse",
  "g",
]);

export const A4_ALLOWED_SVG_CLASS_TOKENS = new Set([
  "size-2.5",
  "size-3",
  "size-3.5",
  "size-4",
  "shrink-0",
  "text-foreground",
  "text-muted-foreground",
  "text-muted-foreground/45",
  "text-muted-foreground/50",
  "text-muted-foreground/55",
  "text-muted-foreground/65",
  "text-muted-foreground/70",
  "text-success-foreground",
  "text-info-foreground",
  "text-info-foreground/80",
  "text-info-foreground/85",
  "text-warning-foreground",
  "text-warning-foreground/85",
  "text-warning-foreground/90",
  "text-error-foreground",
  "text-metric-input",
  "text-metric-input/85",
  "text-metric-output",
  "text-metric-output/85",
  "text-metric-hit",
  "text-metric-anomaly",
  "text-metric-anomaly/90",
]);

export function sanitizeSvgClassName(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const kept = raw
    .trim()
    .split(/\s+/u)
    .filter((token) => A4_ALLOWED_SVG_CLASS_TOKENS.has(token));
  return kept.length > 0 ? kept.join(" ") : undefined;
}

export type A4UiImperativeCommand = "focus" | "blur" | "select" | "scrollToItem" | "scrollToTop";

export type A4UiMutationOp =
  | {
      readonly op: "create";
      readonly id: number;
      readonly tag: string;
      readonly props: Readonly<Record<string, unknown>>;
    }
  | {
      readonly op: "text";
      readonly id: number;
      readonly text: string;
    }
  | {
      readonly op: "update";
      readonly id: number;
      readonly props: Readonly<Record<string, unknown>>;
      readonly removedKeys: ReadonlyArray<string>;
    }
  | {
      readonly op: "updateText";
      readonly id: number;
      readonly text: string;
    }
  | {
      readonly op: "append";
      readonly parentId: number;
      readonly childId: number;
    }
  | {
      readonly op: "insertBefore";
      readonly parentId: number;
      readonly childId: number;
      readonly beforeId: number;
    }
  | {
      readonly op: "remove";
      readonly parentId: number;
      readonly childId: number;
    }
  | {
      readonly op: "hide";
      readonly id: number;
      readonly hidden: boolean;
    };

export type A4UiHostToWorkerMessage =
  | {
      readonly type: "init";
      readonly context: A4PanelRuntimeContext;
    }
  | {
      readonly type: "context_update";
      readonly context: A4PanelRuntimeContext;
    }
  | {
      readonly type: "event";
      readonly nodeId: number;
      readonly propName: string;
      readonly payload?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "rpc_result";
      readonly callId: number;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: string;
    }
  | {
      readonly type: "clipboard_result";
      readonly callId: number;
      readonly ok: boolean;
      readonly error?: string;
    };

export type A4UiWorkerToHostMessage =
  | { readonly type: "ready" }
  | { readonly type: "commit"; readonly ops: ReadonlyArray<A4UiMutationOp> }
  | {
      readonly type: "imperative";
      readonly nodeId: number;
      readonly command: A4UiImperativeCommand;
      readonly arg?: string;
    }
  | {
      readonly type: "rpc_call";
      readonly callId: number;
      readonly method: string;
      readonly params: Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: "clipboard_write";
      readonly callId: number;
      readonly text: string;
    }
  | {
      readonly type: "runtime_error";
      readonly message: string;
      readonly stack?: string;
    };
