import type { ComponentType, ReactElement, ReactNode, Ref } from "react";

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

export interface ButtonProps {
  readonly variant?: "default" | "outline" | "ghost" | "ghost-muted" | "secondary";
  readonly size?: "default" | "sm" | "xs" | "icon-xs";
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly stopPropagation?: boolean;
  readonly onClick?: () => void;
  readonly children?: ReactNode;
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

export interface TabsProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly items: ReadonlyArray<A4TabOption>;
  readonly ariaLabel?: string;
  readonly variant?: "segmented" | "inline";
}

export interface AlertProps {
  readonly tone?: "info" | "warning" | "error" | "metric-anomaly" | "metric-hit";
  readonly title: ReactNode;
  readonly action?: ReactNode;
  readonly children?: ReactNode;
}

export interface TooltipProps {
  readonly label: ReactNode;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly sideOffset?: number;
  readonly variant?: "default" | "code";
  readonly disabled?: boolean;
  readonly children: ReactNode;
}

export interface ScrollAreaProps {
  readonly ref?: Ref<A4ScrollAreaHandle>;
  readonly scrollToItemId?: string | null;
  readonly children?: ReactNode;
}

export interface CopyButtonProps {
  readonly text: string;
  readonly label?: string;
  readonly copiedLabel?: string;
}

export interface CodeBlockProps {
  readonly code: string;
  readonly maxHeight?: "sm" | "md" | "lg";
}

export interface DiffBlockProps {
  readonly lines: ReadonlyArray<A4DiffLine>;
}

export interface ProgressBarProps {
  readonly segments: ReadonlyArray<A4ProgressSegment>;
  readonly width?: "full" | "compact";
  readonly tooltip?: string;
}

export interface OverviewRulerProps {
  readonly marks: ReadonlyArray<A4RulerMark>;
  readonly ariaLabel?: string;
  readonly onSelectMark: (itemId: string) => void;
}

export type A4PanelComponent = ComponentType<Record<string, never>>;

export declare const Box: (props: BoxProps) => ReactElement;
export declare const Text: (props: TextProps) => ReactElement;
export declare const Button: (props: ButtonProps) => ReactElement;
export declare const Input: (props: InputProps) => ReactElement;
export declare const Badge: (props: BadgeProps) => ReactElement;
export declare const Tabs: (props: TabsProps) => ReactElement;
export declare const Separator: () => ReactElement;
export declare const Spinner: () => ReactElement;
export declare const Alert: (props: AlertProps) => ReactElement;
export declare const Tooltip: (props: TooltipProps) => ReactElement;
export declare const ScrollArea: (props: ScrollAreaProps) => ReactElement;
export declare const CopyButton: (props: CopyButtonProps) => ReactElement;
export declare const CodeBlock: (props: CodeBlockProps) => ReactElement;
export declare const DiffBlock: (props: DiffBlockProps) => ReactElement;
export declare const ProgressBar: (props: ProgressBarProps) => ReactElement;
export declare const OverviewRuler: (props: OverviewRulerProps) => ReactElement;

export declare function usePanelContext(): A4PanelRuntimeContext;
export declare function usePluginRpc(): A4PluginRpcCaller;
export declare function copyText(text: string): Promise<void>;
export declare function definePanel(component: A4PanelComponent): A4PanelComponent;
