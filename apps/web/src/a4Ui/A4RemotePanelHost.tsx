import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, CheckIcon, CopyIcon } from "lucide-react";
import {
  createElement,
  Fragment,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

import { fetchA4PanelBundle, invokeA4PluginRpc } from "../a4Plugins/client";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Separator } from "~/components/ui/separator";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { TooltipScrollDismissArea } from "~/components/ui/tooltip";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { compileA4UiWorkerBootstrapSource } from "./moduleRewrite";
import {
  A4_ALLOWED_SVG_TAGS,
  type A4DiffLine,
  type A4PanelRuntimeContext,
  type A4ProgressSegment,
  type A4RulerMark,
  type A4TabOption,
  type A4UiHostToWorkerMessage,
  type A4UiImperativeCommand,
  type A4UiWorkerToHostMessage,
} from "./protocol";
import { resolveBoxClassName, resolveTextClassName } from "./styleMaps";
import {
  applyA4UiMutationOps,
  EMPTY_A4_REMOTE_TREE,
  type A4RemoteTreeNode,
  type A4RemoteTreeState,
} from "./treeStore";
import workerHarnessUrl from "./workerHarness.ts?worker&url";

type ImperativeDispatcher = (command: A4UiImperativeCommand, arg?: string) => void;
type EventSender = (
  nodeId: number,
  propName: string,
  payload?: Readonly<Record<string, unknown>>,
) => void;

function findNearestMarkIndex(
  marks: ReadonlyArray<A4RulerMark>,
  pointerPercent: number,
  maxDistancePercent: number,
): number | null {
  let bestIndex: number | null = null;
  let bestDistance = maxDistancePercent;
  for (let index = 0; index < marks.length; index += 1) {
    const mark = marks[index];
    if (!mark) continue;
    const distance = Math.abs(mark.topPercent - pointerPercent);
    if (distance <= bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  return bestIndex;
}

function HostSyncedInput({
  nodeId,
  props,
  sendEvent,
  registerImperative,
}: {
  readonly nodeId: number;
  readonly props: Readonly<Record<string, unknown>>;
  readonly sendEvent: EventSender;
  readonly registerImperative: (nodeId: number, fn: ImperativeDispatcher | null) => void;
}) {
  const isControlled = typeof props.value === "string";
  const initialText =
    typeof props.value === "string"
      ? props.value
      : typeof props.defaultValue === "string"
        ? props.defaultValue
        : "";
  const [draft, setDraft] = useState<{ readonly seq: number; readonly text: string }>({
    seq: 0,
    text: initialText,
  });
  const [isComposing, setIsComposing] = useState(false);
  const inputDomRef = useRef<HTMLInputElement | null>(null);

  const ackSeq = typeof props.__ackSeq === "number" ? props.__ackSeq : 0;
  const displayedValue =
    isControlled && !isComposing && ackSeq >= draft.seq ? String(props.value) : draft.text;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the underlying HTMLInputElement in the imperative handle table so worker ref.current.focus()/blur()/select() reach it
  useEffect(() => {
    registerImperative(nodeId, (command) => {
      const el = inputDomRef.current;
      if (!el) return;
      if (command === "focus") el.focus();
      else if (command === "blur") el.blur();
      else if (command === "select") el.select();
    });
    return () => {
      registerImperative(nodeId, null);
    };
  }, [nodeId, registerImperative]);

  const inputSize =
    props.size === "sm" || props.size === "compact" || props.size === "default" ? props.size : "sm";
  const inputType = props.type === "search" ? "search" : "text";
  const inputFont = props.font === "mono" ? "mono" : "default";
  const hasOnChange = props.__has_onChange === true;

  return (
    <Input
      ref={inputDomRef}
      nativeInput
      size={inputSize}
      type={inputType}
      font={inputFont}
      value={displayedValue}
      placeholder={typeof props.placeholder === "string" ? props.placeholder : undefined}
      disabled={props.disabled === true}
      onClick={(event) => {
        event.stopPropagation();
      }}
      onCompositionStart={() => {
        setIsComposing(true);
      }}
      onCompositionEnd={(event) => {
        const nextText = event.currentTarget.value;
        const nextSeq = draft.seq + 1;
        setIsComposing(false);
        setDraft({ seq: nextSeq, text: nextText });
        if (hasOnChange) {
          sendEvent(nodeId, "onChange", { value: nextText, seq: nextSeq });
        }
      }}
      onChange={(event) => {
        const nextText = event.currentTarget.value;
        if (isComposing) {
          setDraft((prev) => ({ seq: prev.seq, text: nextText }));
          return;
        }
        const nextSeq = draft.seq + 1;
        setDraft({ seq: nextSeq, text: nextText });
        if (hasOnChange) {
          sendEvent(nodeId, "onChange", { value: nextText, seq: nextSeq });
        }
      }}
    />
  );
}

function HostSyncedTabs({
  nodeId,
  props,
  sendEvent,
}: {
  readonly nodeId: number;
  readonly props: Readonly<Record<string, unknown>>;
  readonly sendEvent: EventSender;
}) {
  const remoteValue = typeof props.value === "string" ? props.value : "";
  const ackSeq = typeof props.__ackSeq === "number" ? props.__ackSeq : 0;
  const [draft, setDraft] = useState<{ readonly seq: number; readonly value: string }>({
    seq: 0,
    value: remoteValue,
  });
  const activeValue = ackSeq >= draft.seq ? remoteValue : draft.value;
  const items = Array.isArray(props.items) ? (props.items as ReadonlyArray<A4TabOption>) : [];
  const isInline = props.variant === "inline";

  return (
    <div
      role="tablist"
      aria-label={typeof props.ariaLabel === "string" ? props.ariaLabel : undefined}
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "inline-flex items-center",
        isInline ? "gap-1" : "rounded-md bg-muted/70 p-0.5 text-2xs",
      )}
    >
      {items.map((tab) => {
        const selected = tab.value === activeValue;
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={(event) => {
              event.stopPropagation();
              const nextSeq = draft.seq + 1;
              setDraft({ seq: nextSeq, value: tab.value });
              if (props.__has_onChange === true) {
                sendEvent(nodeId, "onChange", { value: tab.value, seq: nextSeq });
              }
            }}
            className={cn(
              "cursor-pointer rounded px-2 transition-colors",
              isInline ? "h-5 text-3xs" : "h-6",
              selected
                ? isInline
                  ? "bg-accent font-medium text-foreground"
                  : "bg-background font-medium text-foreground shadow-2xs"
                : tab.tone === "metric-anomaly"
                  ? "text-metric-anomaly hover:text-foreground"
                  : tab.tone === "error"
                    ? "text-error-foreground hover:text-foreground"
                    : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

function HostCopyButton({ text }: { readonly text: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        if (typeof navigator === "undefined" || !navigator.clipboard) return;
        void navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
          },
          () => undefined,
        );
      }}
      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded px-1.5 font-mono text-3xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {copied ? (
        <CheckIcon className="size-3 text-info-foreground" />
      ) : (
        <CopyIcon className="size-3" />
      )}
      <span>{copied ? <T>Copied</T> : <T>Copy</T>}</span>
    </button>
  );
}

function HostScrollArea({
  nodeId,
  scrollToItemId,
  registerImperative,
  children,
}: {
  readonly nodeId: number;
  readonly scrollToItemId: string | undefined;
  readonly registerImperative: (nodeId: number, fn: ImperativeDispatcher | null) => void;
  readonly children: ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers scroll viewport DOM element for imperative ref.current.scrollToItem() and scrollToTop() calls
  useEffect(() => {
    registerImperative(nodeId, (command, arg) => {
      const container = viewportRef.current;
      if (!container) return;
      if (command === "scrollToTop") {
        container.scrollTo({ top: 0, behavior: "smooth" });
      } else if (command === "scrollToItem" && arg) {
        const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(arg) : arg;
        const target = container.querySelector<HTMLElement>(`[data-a4-item-id="${escaped}"]`);
        target?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
    return () => {
      registerImperative(nodeId, null);
    };
  }, [nodeId, registerImperative]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM viewport smoothly when declarative scrollToItemId changes
  useEffect(() => {
    if (!scrollToItemId) return;
    const frame = window.requestAnimationFrame(() => {
      const container = viewportRef.current;
      if (!container) return;
      const escaped =
        typeof CSS !== "undefined" && CSS.escape ? CSS.escape(scrollToItemId) : scrollToItemId;
      const target = container.querySelector<HTMLElement>(`[data-a4-item-id="${escaped}"]`);
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [scrollToItemId]);

  return (
    <TooltipScrollDismissArea ref={viewportRef} className="min-h-0 flex-1 overflow-y-auto">
      {children}
    </TooltipScrollDismissArea>
  );
}

function HostOverviewRuler({
  nodeId,
  props,
  sendEvent,
}: {
  readonly nodeId: number;
  readonly props: Readonly<Record<string, unknown>>;
  readonly sendEvent: EventSender;
}) {
  const gt = useGT();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const marks = Array.isArray(props.marks) ? (props.marks as ReadonlyArray<A4RulerMark>) : [];
  if (marks.length === 0) return null;

  const activeMark =
    hoveredIndex !== null && hoveredIndex < marks.length ? (marks[hoveredIndex] ?? null) : null;

  const handleMove = (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return;
    const pct = ((event.clientY - rect.top) / rect.height) * 100;
    setHoveredIndex(findNearestMarkIndex(marks, pct, 8));
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return;
    const pct = ((event.clientY - rect.top) / rect.height) * 100;
    const idx = findNearestMarkIndex(marks, pct, 10);
    const target = idx !== null ? marks[idx] : undefined;
    if (target && props.__has_onSelectMark === true) {
      sendEvent(nodeId, "onSelectMark", { itemId: target.itemId });
    }
  };

  return (
    <div
      aria-label={
        typeof props.ariaLabel === "string" ? props.ariaLabel : gt`Anomaly overview ruler`
      }
      onMouseMove={handleMove}
      onMouseLeave={() => setHoveredIndex(null)}
      onClick={handleClick}
      className="relative w-3.5 shrink-0 cursor-pointer select-none border-l border-border/50 bg-muted/15"
    >
      {marks.map((mark, index) => {
        const isActive = hoveredIndex === index;
        return (
          <span
            key={mark.itemId}
            aria-hidden="true"
            style={{ top: `${mark.topPercent}%` }}
            className={cn(
              "pointer-events-none absolute h-0 -translate-y-1/2 rounded-none transition-opacity",
              mark.tone === "error"
                ? "inset-x-0 border-t-2 border-metric-anomaly"
                : mark.tone === "warning"
                  ? cn(
                      "left-1.5 right-0 border-metric-anomaly/70",
                      isActive ? "border-t-2" : "border-t",
                    )
                  : cn("left-0 right-1.5 border-metric-hit", isActive ? "border-t-2" : "border-t"),
              isActive ? "opacity-100" : "opacity-85",
            )}
          />
        );
      })}

      {activeMark ? (
        <div
          style={{ top: `${Math.min(86, Math.max(8, activeMark.topPercent))}%` }}
          className="pointer-events-none absolute right-full z-30 mr-2 w-64 -translate-y-1/2 rounded-md border border-border bg-popover px-2.5 py-2 text-popover-foreground shadow-md"
        >
          <div className="flex items-center justify-between gap-1.5 font-mono text-3xs">
            <span className="truncate font-semibold">{activeMark.title}</span>
            {activeMark.mergedCount > 1 ? (
              <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-muted-foreground">
                +<Var>{activeMark.mergedCount - 1}</Var>
              </span>
            ) : null}
          </div>
          <p
            className={cn(
              "mt-0.5 line-clamp-2 text-2xs leading-snug",
              activeMark.tone === "error" || activeMark.tone === "warning"
                ? "text-metric-anomaly"
                : "text-metric-hit",
            )}
          >
            {activeMark.label}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function findNamedSlotNode(
  tree: A4RemoteTreeState,
  parentNode: Extract<A4RemoteTreeNode, { kind: "element" }>,
  slotName: string,
): Extract<A4RemoteTreeNode, { kind: "element" }> | null {
  for (const childId of parentNode.childIds) {
    const child = tree.nodes[childId];
    if (
      child &&
      child.kind === "element" &&
      child.tag === "a4-slot" &&
      child.props.name === slotName
    ) {
      return child;
    }
  }
  return null;
}

function RemoteNodeView({
  nodeId,
  tree,
  sendEvent,
  registerImperative,
}: {
  readonly nodeId: number;
  readonly tree: A4RemoteTreeState;
  readonly sendEvent: EventSender;
  readonly registerImperative: (nodeId: number, fn: ImperativeDispatcher | null) => void;
}) {
  const node = tree.nodes[nodeId];
  if (!node || node.hidden) return null;

  if (node.kind === "text") {
    return <>{node.text}</>;
  }

  const renderChildList = (ids: ReadonlyArray<number>) =>
    ids.map((cid) => (
      <RemoteNodeView
        key={cid}
        nodeId={cid}
        tree={tree}
        sendEvent={sendEvent}
        registerImperative={registerImperative}
      />
    ));

  const { tag, props, childIds } = node;

  if (A4_ALLOWED_SVG_TAGS.has(tag)) {
    const svgProps: Record<string, unknown> = { ...props };
    return createElement(tag, svgProps, ...renderChildList(childIds));
  }

  switch (tag) {
    case "a4-slot":
      return <Fragment>{renderChildList(childIds)}</Fragment>;

    case "a4-box": {
      const hasClick = props.__has_onClick === true;
      const className = resolveBoxClassName(props, hasClick);
      const itemId = typeof props.itemId === "string" ? props.itemId : undefined;
      const handleClick = hasClick
        ? (event: MouseEvent<HTMLElement>) => {
            if (props.stopPropagation === true) {
              event.stopPropagation();
            }
            sendEvent(nodeId, "onClick");
          }
        : undefined;

      if (props.as === "button") {
        return (
          <button
            type="button"
            data-a4-item-id={itemId}
            onClick={handleClick}
            className={className}
          >
            {renderChildList(childIds)}
          </button>
        );
      }
      const Tag = props.as === "header" ? "header" : props.as === "section" ? "section" : "div";
      return (
        <Tag data-a4-item-id={itemId} onClick={handleClick} className={className}>
          {renderChildList(childIds)}
        </Tag>
      );
    }

    case "a4-text":
      return <span className={resolveTextClassName(props)}>{renderChildList(childIds)}</span>;

    case "a4-button": {
      const variant =
        props.variant === "outline" ||
        props.variant === "ghost" ||
        props.variant === "ghost-muted" ||
        props.variant === "secondary"
          ? props.variant
          : "default";
      const size =
        props.size === "sm" || props.size === "xs" || props.size === "icon-xs"
          ? props.size
          : "default";
      return (
        <Button
          variant={variant}
          size={size}
          aria-label={typeof props.ariaLabel === "string" ? props.ariaLabel : undefined}
          disabled={props.disabled === true}
          onClick={(event) => {
            if (props.stopPropagation !== false) {
              event.stopPropagation();
            }
            if (props.__has_onClick === true) {
              sendEvent(nodeId, "onClick");
            }
          }}
        >
          {renderChildList(childIds)}
        </Button>
      );
    }

    case "a4-input":
      return (
        <HostSyncedInput
          nodeId={nodeId}
          props={props}
          sendEvent={sendEvent}
          registerImperative={registerImperative}
        />
      );

    case "a4-badge": {
      const tone = props.tone;
      const toneClass =
        tone === "metric-input"
          ? "border border-metric-input-border bg-metric-input-bg text-metric-input"
          : tone === "metric-output"
            ? "border border-metric-output-border bg-metric-output-bg text-metric-output"
            : tone === "metric-hit"
              ? "border border-metric-hit-border bg-metric-hit-bg text-metric-hit"
              : tone === "metric-anomaly"
                ? "border border-metric-anomaly-border bg-metric-anomaly-bg text-metric-anomaly"
                : tone === "error"
                  ? "bg-destructive/15 font-medium text-error-foreground"
                  : tone === "warning"
                    ? "bg-warning/15 text-warning-foreground"
                    : tone === "success"
                      ? "bg-success/15 text-success-foreground"
                      : tone === "info"
                        ? "bg-info/15 text-info-foreground"
                        : tone === "muted"
                          ? "bg-muted/80 text-muted-foreground"
                          : "bg-muted text-foreground/85";
      const sizeClass =
        props.size === "xs" ? "text-xs" : props.size === "2xs" ? "text-2xs" : "text-3xs";
      return (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 leading-none",
            props.font !== "default" && "font-mono",
            props.tabularNums === true && "tabular-nums",
            sizeClass,
            toneClass,
          )}
        >
          {renderChildList(childIds)}
        </span>
      );
    }

    case "a4-tabs":
      return <HostSyncedTabs nodeId={nodeId} props={props} sendEvent={sendEvent} />;

    case "a4-separator":
      return <Separator />;

    case "a4-spinner":
      return <Spinner />;

    case "a4-alert": {
      const titleSlot = findNamedSlotNode(tree, node, "title");
      const actionSlot = findNamedSlotNode(tree, node, "action");
      const bodySlot = findNamedSlotNode(tree, node, "body");
      const tone = props.tone;
      return (
        <div
          className={cn(
            "flex flex-col gap-0.5 rounded-md border px-2.5 py-1.5 text-2xs",
            tone === "metric-anomaly"
              ? "border-metric-anomaly-border bg-metric-anomaly-bg text-metric-anomaly"
              : tone === "metric-hit"
                ? "border-metric-hit-border bg-metric-hit-bg text-metric-hit"
                : tone === "error"
                  ? "border-error/35 bg-error-surface/60 text-error-foreground"
                  : tone === "info"
                    ? "border-info/35 bg-info/10 text-info-foreground"
                    : "border-warning/35 bg-warning-surface/60 text-warning-foreground",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 font-medium">
              <AlertTriangleIcon className="size-3.5 shrink-0" />
              <span className="min-w-0">
                {titleSlot ? renderChildList(titleSlot.childIds) : null}
              </span>
            </div>
            {actionSlot ? <div>{renderChildList(actionSlot.childIds)}</div> : null}
          </div>
          {bodySlot ? (
            <div className="text-2xs text-muted-foreground">
              {renderChildList(bodySlot.childIds)}
            </div>
          ) : null}
        </div>
      );
    }

    case "a4-tooltip": {
      const triggerSlot = findNamedSlotNode(tree, node, "trigger");
      const labelSlot = findNamedSlotNode(tree, node, "label");
      const firstTriggerChildId = triggerSlot?.childIds[0];
      if (firstTriggerChildId === undefined) return null;
      const triggerElement = (
        <RemoteNodeView
          nodeId={firstTriggerChildId}
          tree={tree}
          sendEvent={sendEvent}
          registerImperative={registerImperative}
        />
      );
      if (props.disabled === true || !labelSlot) {
        return triggerElement;
      }
      const side =
        props.side === "bottom" || props.side === "left" || props.side === "right"
          ? props.side
          : "top";
      const variant = props.variant === "code" ? "code" : "default";
      const sideOffset = typeof props.sideOffset === "number" ? props.sideOffset : 6;

      const triggerChildNode = tree.nodes[firstTriggerChildId];
      const isBlockTrigger =
        triggerChildNode?.kind === "element" && triggerChildNode.props.fullWidth === true;

      return (
        <SharedTooltipTrigger
          side={side}
          sideOffset={sideOffset}
          variant={variant}
          label={<div>{renderChildList(labelSlot.childIds)}</div>}
          render={
            isBlockTrigger ? (
              <div className="block w-full min-w-0">{triggerElement}</div>
            ) : (
              <span className="inline-flex min-w-0 items-center">{triggerElement}</span>
            )
          }
        />
      );
    }

    case "a4-scroll-area":
      return (
        <HostScrollArea
          nodeId={nodeId}
          scrollToItemId={
            typeof props.scrollToItemId === "string" ? props.scrollToItemId : undefined
          }
          registerImperative={registerImperative}
        >
          {renderChildList(childIds)}
        </HostScrollArea>
      );

    case "a4-copy-button":
      return <HostCopyButton text={typeof props.text === "string" ? props.text : ""} />;

    case "a4-code-block": {
      const maxHeightClass =
        props.maxHeight === "sm" ? "max-h-36" : props.maxHeight === "md" ? "max-h-52" : "max-h-72";
      return (
        <pre
          className={cn(
            "overflow-auto whitespace-pre-wrap break-words rounded border border-border/60 bg-code p-2.5 font-mono text-2xs leading-relaxed text-foreground/90",
            maxHeightClass,
          )}
        >
          {typeof props.code === "string" ? props.code : ""}
        </pre>
      );
    }

    case "a4-diff-block": {
      const lines = Array.isArray(props.lines) ? (props.lines as ReadonlyArray<A4DiffLine>) : [];
      return (
        <div className="max-h-72 overflow-auto rounded border border-border/60 bg-code font-mono text-2xs leading-relaxed">
          {lines.map((line) => (
            <div
              key={line.id}
              className={cn(
                "whitespace-pre-wrap break-all px-2 py-0.5",
                line.kind === "removed" && "bg-diff-deletion/15 text-diff-deletion-foreground",
                line.kind === "added" && "bg-diff-addition/15 text-diff-addition-foreground",
                line.kind === "context" && "text-muted-foreground",
              )}
            >
              <span className="mr-2 inline-block w-3 select-none opacity-65">
                {line.kind === "removed" ? "-" : line.kind === "added" ? "+" : " "}
              </span>
              {line.text}
            </div>
          ))}
        </div>
      );
    }

    case "a4-progress-bar": {
      const segments = Array.isArray(props.segments)
        ? (props.segments as ReadonlyArray<A4ProgressSegment>)
        : [];
      const bar = (
        <div
          className={cn(
            "flex h-1.5 overflow-hidden rounded-full bg-muted",
            props.width === "compact" ? "w-16 shrink-0" : "w-full",
          )}
        >
          {segments.map((seg) => (
            <div
              key={seg.key}
              style={{ width: `${Math.max(0, Math.min(100, seg.percent))}%` }}
              className={cn(
                seg.tone === "metric-hit"
                  ? "bg-metric-hit"
                  : seg.tone === "metric-input"
                    ? "bg-metric-input"
                    : seg.tone === "metric-output"
                      ? "bg-metric-output"
                      : seg.tone === "metric-anomaly"
                        ? "bg-metric-anomaly"
                        : seg.tone === "success"
                          ? "bg-success/85"
                          : seg.tone === "info"
                            ? "bg-info"
                            : seg.tone === "warning"
                              ? "bg-warning"
                              : seg.tone === "error"
                                ? "bg-destructive"
                                : "bg-foreground/35",
              )}
            />
          ))}
        </div>
      );
      if (typeof props.tooltip === "string" && props.tooltip.length > 0) {
        return <SharedTooltipTrigger label={props.tooltip} render={bar} />;
      }
      return bar;
    }

    case "a4-overview-ruler":
      return <HostOverviewRuler nodeId={nodeId} props={props} sendEvent={sendEvent} />;

    default:
      return null;
  }
}

export function A4RemotePanelHost({
  pluginId,
  panelId,
  threadRef,
  visible,
}: {
  readonly pluginId: string;
  readonly panelId: string;
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const threadShell = useQuietThreadShell(threadRef);
  const isThreadActive = threadShell?.runtime ? threadRuntimeIsActive(threadShell.runtime) : false;

  const [tree, setTree] = useState<A4RemoteTreeState>(EMPTY_A4_REMOTE_TREE);
  const [status, setStatus] = useState<{
    readonly key: string;
    readonly error: string | null;
  }>({ key: "", error: null });

  const workerRef = useRef<Worker | null>(null);
  const imperativeMapRef = useRef<Map<number, ImperativeDispatcher>>(new Map());
  const latestContextRef = useRef<A4PanelRuntimeContext>({
    pluginId,
    panelId,
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    isThreadActive,
    visible,
  });

  const panelInstanceKey = `${threadRef.environmentId}:${pluginId}:${panelId}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- spawns and binds the sandboxed Web Worker panel runtime to the server-fetched plugin uiEntry bundle
  useEffect(() => {
    let disposed = false;
    let activeWorker: Worker | null = null;
    let bootstrapBlobUrl: string | null = null;
    const imperativeMap = imperativeMapRef.current;

    const revokeBootstrapBlob = () => {
      if (bootstrapBlobUrl !== null) {
        URL.revokeObjectURL(bootstrapBlobUrl);
        bootstrapBlobUrl = null;
      }
    };

    void fetchA4PanelBundle(threadRef.environmentId, pluginId, panelId).then((res) => {
      if (disposed) return;
      if (!res.ok) {
        setStatus({ key: panelInstanceKey, error: res.error });
        return;
      }

      let bootstrapSource: string;
      try {
        const resolvedHarnessUrl = new URL(workerHarnessUrl, document.baseURI).href;
        bootstrapSource = compileA4UiWorkerBootstrapSource(res.data.code, resolvedHarnessUrl);
      } catch (compileErr) {
        setStatus({
          key: panelInstanceKey,
          error: compileErr instanceof Error ? compileErr.message : String(compileErr),
        });
        return;
      }

      bootstrapBlobUrl = URL.createObjectURL(
        new Blob([bootstrapSource], { type: "text/javascript" }),
      );
      const worker = new Worker(bootstrapBlobUrl, {
        type: "module",
        name: `a4-ui:${pluginId}:${panelId}`,
      });
      activeWorker = worker;
      workerRef.current = worker;

      worker.onmessage = (event: MessageEvent<A4UiWorkerToHostMessage>) => {
        if (disposed) return;
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;

        switch (msg.type) {
          case "ready": {
            revokeBootstrapBlob();
            const initMsg: A4UiHostToWorkerMessage = {
              type: "init",
              context: latestContextRef.current,
            };
            worker.postMessage(initMsg, []);
            break;
          }
          case "commit": {
            setTree((prev) => applyA4UiMutationOps(prev, msg.ops));
            setStatus({ key: panelInstanceKey, error: null });
            break;
          }
          case "imperative": {
            const fn = imperativeMap.get(msg.nodeId);
            fn?.(msg.command, msg.arg);
            break;
          }
          case "rpc_call": {
            const currentCtx = latestContextRef.current;
            void invokeA4PluginRpc(threadRef.environmentId, {
              pluginId,
              method: msg.method,
              params: msg.params,
              threadId: currentCtx.threadId,
            }).then((rpcRes) => {
              if (disposed) return;
              const reply: A4UiHostToWorkerMessage = rpcRes.ok
                ? { type: "rpc_result", callId: msg.callId, ok: true, result: rpcRes.data.result }
                : { type: "rpc_result", callId: msg.callId, ok: false, error: rpcRes.error };
              worker.postMessage(reply, []);
            });
            break;
          }
          case "clipboard_write": {
            if (typeof navigator !== "undefined" && navigator.clipboard) {
              void navigator.clipboard.writeText(msg.text).then(
                () => {
                  if (!disposed) {
                    worker.postMessage(
                      {
                        type: "clipboard_result",
                        callId: msg.callId,
                        ok: true,
                      } satisfies A4UiHostToWorkerMessage,
                      [],
                    );
                  }
                },
                (err: unknown) => {
                  if (!disposed) {
                    worker.postMessage(
                      {
                        type: "clipboard_result",
                        callId: msg.callId,
                        ok: false,
                        error: err instanceof Error ? err.message : String(err),
                      } satisfies A4UiHostToWorkerMessage,
                      [],
                    );
                  }
                },
              );
            }
            break;
          }
          case "runtime_error": {
            revokeBootstrapBlob();
            setStatus({ key: panelInstanceKey, error: msg.message });
            break;
          }
        }
      };

      worker.onerror = (err) => {
        if (disposed) return;
        revokeBootstrapBlob();
        setStatus({
          key: panelInstanceKey,
          error: err.message || m(msg("Plugin UI worker crashed unexpectedly.")),
        });
      };
    });

    return () => {
      disposed = true;
      workerRef.current = null;
      imperativeMap.clear();
      revokeBootstrapBlob();
      activeWorker?.terminate();
    };
  }, [panelInstanceKey, pluginId, panelId, threadRef.environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes thread/visibility context updates to the running Web Worker panel instance
  useEffect(() => {
    const nextCtx: A4PanelRuntimeContext = {
      pluginId,
      panelId,
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      isThreadActive,
      visible,
    };
    latestContextRef.current = nextCtx;
    const msg: A4UiHostToWorkerMessage = {
      type: "context_update",
      context: nextCtx,
    };
    workerRef.current?.postMessage(msg, []);
  }, [pluginId, panelId, threadRef.environmentId, threadRef.threadId, isThreadActive, visible]);

  const sendEvent: EventSender = (nodeId, propName, payload) => {
    const msg: A4UiHostToWorkerMessage = {
      type: "event",
      nodeId,
      propName,
      ...(payload === undefined ? {} : { payload }),
    };
    workerRef.current?.postMessage(msg, []);
  };

  const registerImperative = (nodeId: number, fn: ImperativeDispatcher | null) => {
    if (fn === null) {
      imperativeMapRef.current.delete(nodeId);
    } else {
      imperativeMapRef.current.set(nodeId, fn);
    }
  };

  const activeError = status.key === panelInstanceKey ? status.error : null;
  const isBooting = status.key !== panelInstanceKey && tree.rootChildIds.length === 0;

  if (activeError) {
    return (
      <div className="m-4 flex flex-col gap-1.5 rounded-md border border-error/35 bg-error-surface/60 p-3 text-xs text-error-foreground">
        <div className="flex items-center gap-1.5 font-medium">
          <AlertTriangleIcon className="size-3.5 shrink-0" />
          <span>
            <T>
              Plugin panel failed (<Var>{pluginId}</Var>)
            </T>
          </span>
        </div>
        <pre className="whitespace-pre-wrap break-words font-mono text-2xs text-muted-foreground">
          {activeError}
        </pre>
      </div>
    );
  }

  if (isBooting) {
    return (
      <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
        <Spinner />
        <span>
          <T>Loading plugin panel...</T>
        </span>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {tree.rootChildIds.map((childId) => (
        <RemoteNodeView
          key={childId}
          nodeId={childId}
          tree={tree}
          sendEvent={sendEvent}
          registerImperative={registerImperative}
        />
      ))}
    </div>
  );
}

export default A4RemotePanelHost;
