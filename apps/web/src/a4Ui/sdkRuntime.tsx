import {
  createContext,
  createElement,
  use,
  useImperativeHandle,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  type Ref,
} from "react";

import type {
  A4DiffLine,
  A4PanelRuntimeContext,
  A4ProgressSegment,
  A4RulerMark,
  A4SpaceScale,
  A4SurfaceTone,
  A4TabOption,
  A4TextSize,
  A4Tone,
} from "./protocol";
import type { A4WorkerNodePublicHandle } from "./reconciler";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "a4-input": Record<string, unknown>;
      "a4-scroll-area": Record<string, unknown>;
    }
  }
}

export interface A4InputHandle {
  readonly focus: () => void;
  readonly blur: () => void;
  readonly select: () => void;
}

export interface A4ScrollAreaHandle {
  readonly scrollToItem: (itemId: string) => void;
  readonly scrollToTop: () => void;
}

export interface A4InputChangeEvent {
  readonly target: { readonly value: string };
  readonly currentTarget: { readonly value: string };
}

export type A4PluginRpcCaller = <TResult = unknown>(
  method: string,
  params?: Readonly<Record<string, unknown>>,
) => Promise<TResult>;

export interface A4WorkerBridgeServices {
  readonly context: A4PanelRuntimeContext;
  readonly callRpc: A4PluginRpcCaller;
  readonly copyText: (text: string) => Promise<void>;
}

const defaultContext: A4PanelRuntimeContext = {
  pluginId: "",
  panelId: "",
  environmentId: "",
  threadId: "",
  isThreadActive: false,
  visible: true,
};

let activeClipboardWriter: ((text: string) => Promise<void>) | null = null;

export function setActiveWorkerClipboardWriter(
  writer: ((text: string) => Promise<void>) | null,
): void {
  activeClipboardWriter = writer;
}

export const A4WorkerBridgeContext = createContext<A4WorkerBridgeServices>({
  context: defaultContext,
  callRpc: () => Promise.reject(new Error("[A4 UI] Plugin RPC bridge is not initialized.")),
  copyText: () => Promise.reject(new Error("[A4 UI] Clipboard bridge is not initialized.")),
});

export function usePanelContext(): A4PanelRuntimeContext {
  return use(A4WorkerBridgeContext).context;
}

export function usePluginRpc(): A4PluginRpcCaller {
  return use(A4WorkerBridgeContext).callRpc;
}

export function copyText(text: string): Promise<void> {
  if (!activeClipboardWriter) {
    return Promise.reject(new Error("[A4 UI] Clipboard bridge is not initialized."));
  }
  return activeClipboardWriter(text);
}

export interface BoxProps {
  readonly as?: "div" | "button" | "section" | "header";
  readonly itemId?: string;
  readonly direction?: "row" | "column";
  readonly wrap?: boolean;
  readonly align?: "start" | "center" | "end" | "baseline" | "stretch";
  readonly justify?: "start" | "center" | "end" | "between";
  readonly gap?: A4SpaceScale;
  readonly gapX?: A4SpaceScale;
  readonly gapY?: A4SpaceScale;
  readonly p?: A4SpaceScale;
  readonly px?: A4SpaceScale;
  readonly py?: A4SpaceScale;
  readonly pt?: A4SpaceScale;
  readonly pb?: A4SpaceScale;
  readonly mt?: A4SpaceScale;
  readonly mb?: A4SpaceScale;
  readonly ml?: A4SpaceScale;
  readonly mr?: A4SpaceScale;
  readonly flex?: "none" | "1" | "shrink-0";
  readonly minW0?: boolean;
  readonly minH0?: boolean;
  readonly fullWidth?: boolean;
  readonly fullHeight?: boolean;
  readonly widthPreset?:
    | "auto"
    | "dot"
    | "line-num"
    | "tok-col"
    | "mini-bar"
    | "hover-card"
    | "search-box"
    | "kv-grid";
  readonly surface?: A4SurfaceTone;
  readonly border?:
    | "none"
    | "all"
    | "top"
    | "bottom"
    | "left-error"
    | "left-warning"
    | "left-metric-anomaly"
    | "bottom-error"
    | "bottom-info"
    | "bottom-metric-anomaly"
    | "bottom-metric-hit";
  readonly divideY?: boolean;
  readonly rounded?: "none" | "xs" | "sm" | "md" | "full";
  readonly overflow?: "visible" | "hidden" | "auto";
  readonly highlighted?: boolean;
  readonly hoverable?: boolean;
  readonly stopPropagation?: boolean;
  readonly onClick?: () => void;
  readonly children?: ReactNode;
}

export function Box(props: BoxProps) {
  return createElement("a4-box", props, props.children);
}

export interface TextProps {
  readonly font?: "default" | "mono";
  readonly size?: A4TextSize;
  readonly weight?: "normal" | "medium" | "semibold";
  readonly tone?: A4Tone;
  readonly truncate?: boolean;
  readonly wrap?: "normal" | "pre-wrap" | "break-all";
  readonly tabularNums?: boolean;
  readonly align?: "left" | "center" | "right";
  readonly widthPreset?: "auto" | "diff-sign" | "line-num" | "tok-col" | "model-name";
  readonly decoration?: "none" | "wavy-error" | "wavy-anomaly";
  readonly selectAll?: boolean;
  readonly selectNone?: boolean;
  readonly leading?: "none" | "snug" | "relaxed";
  readonly ml?: A4SpaceScale;
  readonly mr?: A4SpaceScale;
  readonly children?: ReactNode;
}

export function Text(props: TextProps) {
  return createElement("a4-text", props, props.children);
}

export interface ButtonProps {
  readonly variant?: "default" | "outline" | "ghost" | "ghost-muted" | "secondary";
  readonly size?: "default" | "sm" | "xs" | "icon-xs";
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly stopPropagation?: boolean;
  readonly onClick?: () => void;
  readonly children?: ReactNode;
}

export function Button(props: ButtonProps) {
  return createElement("a4-button", props, props.children);
}

export interface InputProps {
  readonly ref?: Ref<A4InputHandle>;
  readonly type?: "text" | "search";
  readonly size?: "sm" | "compact" | "default";
  readonly font?: "default" | "mono";
  readonly value?: string;
  readonly defaultValue?: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly onChange?: (event: A4InputChangeEvent) => void;
}

export function Input({ ref, onChange, ...rest }: InputProps) {
  const hostRef = useRef<A4WorkerNodePublicHandle | null>(null);
  const [ackSeq, setAckSeq] = useState(0);

  useImperativeHandle(ref, () => ({
    focus() {
      hostRef.current?.sendCommand("focus");
    },
    blur() {
      hostRef.current?.sendCommand("blur");
    },
    select() {
      hostRef.current?.sendCommand("select");
    },
  }));

  const handleHostChange = onChange
    ? (payload?: Readonly<Record<string, unknown>>) => {
        const nextValue = typeof payload?.value === "string" ? payload.value : "";
        if (typeof payload?.seq === "number") {
          setAckSeq(payload.seq);
        }
        onChange({
          target: { value: nextValue },
          currentTarget: { value: nextValue },
        });
      }
    : undefined;

  return <a4-input {...rest} ref={hostRef} __ackSeq={ackSeq} onChange={handleHostChange} />;
}

export interface BadgeProps {
  readonly tone?:
    | "neutral"
    | "muted"
    | "success"
    | "info"
    | "warning"
    | "error"
    | "metric-input"
    | "metric-output"
    | "metric-hit"
    | "metric-anomaly";
  readonly font?: "default" | "mono";
  readonly size?: "xs" | "2xs" | "3xs";
  readonly tabularNums?: boolean;
  readonly children?: ReactNode;
}

export function Badge(props: BadgeProps) {
  return createElement("a4-badge", props, props.children);
}

export interface TabsProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly items: ReadonlyArray<A4TabOption>;
  readonly ariaLabel?: string;
  readonly variant?: "segmented" | "inline";
}

export function Tabs({ onChange, ...rest }: TabsProps) {
  const [ackSeq, setAckSeq] = useState(0);
  const handleHostChange = (payload?: Readonly<Record<string, unknown>>) => {
    const nextValue = typeof payload?.value === "string" ? payload.value : "";
    if (typeof payload?.seq === "number") {
      setAckSeq(payload.seq);
    }
    if (nextValue.length > 0) {
      onChange(nextValue);
    }
  };
  return createElement("a4-tabs", {
    ...rest,
    __ackSeq: ackSeq,
    onChange: handleHostChange,
  });
}

export function Separator() {
  return createElement("a4-separator", null);
}

export function Spinner() {
  return createElement("a4-spinner", null);
}

export interface AlertProps {
  readonly tone?: "info" | "warning" | "error" | "metric-anomaly" | "metric-hit";
  readonly title: ReactNode;
  readonly action?: ReactNode;
  readonly children?: ReactNode;
}

export function Alert({ tone = "warning", title, action, children }: AlertProps) {
  return createElement(
    "a4-alert",
    { tone },
    createElement("a4-slot", { name: "title" }, title),
    action !== undefined && action !== null
      ? createElement("a4-slot", { name: "action" }, action)
      : null,
    children !== undefined && children !== null
      ? createElement("a4-slot", { name: "body" }, children)
      : null,
  );
}

export interface TooltipProps {
  readonly label: ReactNode;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly sideOffset?: number;
  readonly variant?: "default" | "code";
  readonly disabled?: boolean;
  readonly children: ReactNode;
}

export function Tooltip({
  label,
  side = "top",
  sideOffset = 6,
  variant = "default",
  disabled = false,
  children,
}: TooltipProps) {
  return createElement(
    "a4-tooltip",
    { side, sideOffset, variant, disabled },
    createElement("a4-slot", { name: "trigger" }, children),
    disabled ? null : createElement("a4-slot", { name: "label" }, label),
  );
}

export interface ScrollAreaProps {
  readonly ref?: Ref<A4ScrollAreaHandle>;
  readonly scrollToItemId?: string | null;
  readonly children?: ReactNode;
}

export function ScrollArea({ ref, scrollToItemId, children }: ScrollAreaProps) {
  const hostRef = useRef<A4WorkerNodePublicHandle | null>(null);

  useImperativeHandle(ref, () => ({
    scrollToItem(itemId: string) {
      hostRef.current?.sendCommand("scrollToItem", itemId);
    },
    scrollToTop() {
      hostRef.current?.sendCommand("scrollToTop");
    },
  }));

  return (
    <a4-scroll-area ref={hostRef} scrollToItemId={scrollToItemId ?? undefined}>
      {children}
    </a4-scroll-area>
  );
}

export interface CopyButtonProps {
  readonly text: string;
  readonly label?: string;
  readonly copiedLabel?: string;
}

export function CopyButton(props: CopyButtonProps) {
  return createElement("a4-copy-button", props);
}

export interface CodeBlockProps {
  readonly code: string;
  readonly maxHeight?: "sm" | "md" | "lg";
}

export function CodeBlock(props: CodeBlockProps) {
  return createElement("a4-code-block", props);
}

export interface DiffBlockProps {
  readonly lines: ReadonlyArray<A4DiffLine>;
}

export function DiffBlock(props: DiffBlockProps) {
  return createElement("a4-diff-block", props);
}

export interface ProgressBarProps {
  readonly segments: ReadonlyArray<A4ProgressSegment>;
  readonly width?: "full" | "compact";
  readonly tooltip?: string;
}

export function ProgressBar(props: ProgressBarProps) {
  return createElement("a4-progress-bar", props);
}

export interface OverviewRulerProps {
  readonly marks: ReadonlyArray<A4RulerMark>;
  readonly ariaLabel?: string;
  readonly onSelectMark: (itemId: string) => void;
}

export function OverviewRuler({ onSelectMark, ...rest }: OverviewRulerProps) {
  const handleSelect = (payload?: Readonly<Record<string, unknown>>) => {
    if (typeof payload?.itemId === "string") {
      onSelectMark(payload.itemId);
    }
  };
  return createElement("a4-overview-ruler", {
    ...rest,
    onSelectMark: handleSelect,
  });
}

export type A4PanelComponent = ComponentType<Record<string, never>>;

let lastDefinedPanelComponent: A4PanelComponent | null = null;

export function getLastDefinedPanelComponent(): A4PanelComponent | null {
  return lastDefinedPanelComponent;
}

export function definePanel(component: A4PanelComponent): A4PanelComponent {
  lastDefinedPanelComponent = component;
  return component;
}
