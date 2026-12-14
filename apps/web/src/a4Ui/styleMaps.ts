import { cn } from "~/lib/utils";
import type { A4SpaceScale, A4SurfaceTone, A4TextSize, A4Tone } from "./protocol";

const GAP_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "gap-0",
  0.5: "gap-0.5",
  1: "gap-1",
  1.5: "gap-1.5",
  2: "gap-2",
  2.5: "gap-2.5",
  3: "gap-3",
  4: "gap-4",
  6: "gap-6",
  8: "gap-8",
};

const GAP_X_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "gap-x-0",
  0.5: "gap-x-0.5",
  1: "gap-x-1",
  1.5: "gap-x-1.5",
  2: "gap-x-2",
  2.5: "gap-x-2.5",
  3: "gap-x-3",
  4: "gap-x-4",
  6: "gap-x-6",
  8: "gap-x-8",
};

const GAP_Y_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "gap-y-0",
  0.5: "gap-y-0.5",
  1: "gap-y-1",
  1.5: "gap-y-1.5",
  2: "gap-y-2",
  2.5: "gap-y-2.5",
  3: "gap-y-3",
  4: "gap-y-4",
  6: "gap-y-6",
  8: "gap-y-8",
};

const P_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "p-0",
  0.5: "p-0.5",
  1: "p-1",
  1.5: "p-1.5",
  2: "p-2",
  2.5: "p-2.5",
  3: "p-3",
  4: "p-4",
  6: "p-6",
  8: "p-8",
};

const PX_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "px-0",
  0.5: "px-0.5",
  1: "px-1",
  1.5: "px-1.5",
  2: "px-2",
  2.5: "px-2.5",
  3: "px-3",
  4: "px-4",
  6: "px-6",
  8: "px-8",
};

const PY_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "py-0",
  0.5: "py-0.5",
  1: "py-1",
  1.5: "py-1.5",
  2: "py-2",
  2.5: "py-2.5",
  3: "py-3",
  4: "py-4",
  6: "py-6",
  8: "py-8",
};

const PT_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "pt-0",
  0.5: "pt-0.5",
  1: "pt-1",
  1.5: "pt-1.5",
  2: "pt-2",
  2.5: "pt-2.5",
  3: "pt-3",
  4: "pt-4",
  6: "pt-6",
  8: "pt-8",
};

const PB_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "pb-0",
  0.5: "pb-0.5",
  1: "pb-1",
  1.5: "pb-1.5",
  2: "pb-2",
  2.5: "pb-2.5",
  3: "pb-3",
  4: "pb-4",
  6: "pb-6",
  8: "pb-8",
};

const MT_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "mt-0",
  0.5: "mt-0.5",
  1: "mt-1",
  1.5: "mt-1.5",
  2: "mt-2",
  2.5: "mt-2.5",
  3: "mt-3",
  4: "mt-4",
  6: "mt-6",
  8: "mt-8",
};

const MB_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "mb-0",
  0.5: "mb-0.5",
  1: "mb-1",
  1.5: "mb-1.5",
  2: "mb-2",
  2.5: "mb-2.5",
  3: "mb-3",
  4: "mb-4",
  6: "mb-6",
  8: "mb-8",
};

const ML_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "ml-0",
  0.5: "ml-0.5",
  1: "ml-1",
  1.5: "ml-1.5",
  2: "ml-2",
  2.5: "ml-2.5",
  3: "ml-3",
  4: "ml-4",
  6: "ml-6",
  8: "ml-8",
};

const MR_MAP: Readonly<Record<A4SpaceScale, string>> = {
  0: "mr-0",
  0.5: "mr-0.5",
  1: "mr-1",
  1.5: "mr-1.5",
  2: "mr-2",
  2.5: "mr-2.5",
  3: "mr-3",
  4: "mr-4",
  6: "mr-6",
  8: "mr-8",
};

function lookupScale(
  map: Readonly<Record<A4SpaceScale, string>>,
  val: unknown,
): string | undefined {
  return typeof val === "number" && val in map ? map[val as A4SpaceScale] : undefined;
}

function resolveSurfaceClasses(surface: A4SurfaceTone | undefined): string | undefined {
  switch (surface) {
    case "none":
    case undefined:
      return undefined;
    case "card":
      return "bg-background text-foreground";
    case "muted":
      return "bg-muted/35";
    case "subtle":
      return "bg-muted/20";
    case "code":
      return "bg-code";
    case "info":
      return "bg-info/10";
    case "warning":
      return "bg-warning-surface/35";
    case "warning-tint":
      return "bg-warning-surface/12";
    case "error":
      return "bg-error-surface/45";
    case "metric-input":
      return "bg-metric-input-bg";
    case "metric-output":
      return "bg-metric-output-bg";
    case "metric-output-tint":
      return "bg-metric-output-bg/45";
    case "metric-hit":
      return "bg-metric-hit-bg";
    case "metric-anomaly":
      return "bg-metric-anomaly-bg/75";
  }
}

export function resolveBoxClassName(
  props: Readonly<Record<string, unknown>>,
  hasClick: boolean,
): string {
  const direction =
    props.direction === "row"
      ? "flex flex-row"
      : props.direction === "column"
        ? "flex flex-col"
        : undefined;
  const align =
    props.align === "center"
      ? "items-center"
      : props.align === "start"
        ? "items-start"
        : props.align === "end"
          ? "items-end"
          : props.align === "baseline"
            ? "items-baseline"
            : props.align === "stretch"
              ? "items-stretch"
              : undefined;
  const justify =
    props.justify === "between"
      ? "justify-between"
      : props.justify === "center"
        ? "justify-center"
        : props.justify === "end"
          ? "justify-end"
          : props.justify === "start"
            ? "justify-start"
            : undefined;
  const flex =
    props.flex === "1"
      ? "flex-1"
      : props.flex === "shrink-0"
        ? "shrink-0"
        : props.flex === "none"
          ? "flex-none"
          : undefined;
  const widthPreset =
    props.widthPreset === "dot"
      ? "size-2 shrink-0"
      : props.widthPreset === "line-num"
        ? "w-7 shrink-0"
        : props.widthPreset === "tok-col"
          ? "w-12 shrink-0"
          : props.widthPreset === "mini-bar"
            ? "w-16 shrink-0"
            : props.widthPreset === "hover-card"
              ? "w-72 max-w-full"
              : props.widthPreset === "search-box"
                ? "min-w-32 flex-1 sm:max-w-44"
                : props.widthPreset === "kv-grid"
                  ? "flex flex-row items-baseline gap-2"
                  : undefined;

  const border =
    props.border === "all"
      ? "border border-border/70"
      : props.border === "top"
        ? "border-t border-border/45"
        : props.border === "bottom"
          ? "border-b border-border/45"
          : props.border === "left-error"
            ? "border-b border-border/40 border-l-2 border-l-destructive"
            : props.border === "left-warning"
              ? "border-b border-border/40 border-l-2 border-l-warning"
              : props.border === "left-metric-anomaly"
                ? "border-b border-border/40 border-l-2 border-l-metric-anomaly"
                : props.border === "bottom-error"
                  ? "border-b border-error/35"
                  : props.border === "bottom-info"
                    ? "border-b border-info/30"
                    : props.border === "bottom-metric-anomaly"
                      ? "border-b border-metric-anomaly-border"
                      : props.border === "bottom-metric-hit"
                        ? "border-b border-metric-hit-border"
                        : undefined;

  const rounded =
    props.rounded === "xs"
      ? "rounded-xs"
      : props.rounded === "sm"
        ? "rounded"
        : props.rounded === "md"
          ? "rounded-md"
          : props.rounded === "full"
            ? "rounded-full"
            : undefined;

  const overflow =
    props.overflow === "hidden"
      ? "overflow-hidden"
      : props.overflow === "auto"
        ? "overflow-auto"
        : undefined;

  return cn(
    direction,
    props.wrap === true && "flex-wrap",
    align,
    justify,
    flex,
    props.minW0 === true && "min-w-0",
    props.minH0 === true && "min-h-0",
    props.fullWidth === true && "w-full",
    props.fullHeight === true && "h-full",
    widthPreset,
    lookupScale(GAP_MAP, props.gap),
    lookupScale(GAP_X_MAP, props.gapX),
    lookupScale(GAP_Y_MAP, props.gapY),
    lookupScale(P_MAP, props.p),
    lookupScale(PX_MAP, props.px),
    lookupScale(PY_MAP, props.py),
    lookupScale(PT_MAP, props.pt),
    lookupScale(PB_MAP, props.pb),
    lookupScale(MT_MAP, props.mt),
    lookupScale(MB_MAP, props.mb),
    lookupScale(ML_MAP, props.ml),
    lookupScale(MR_MAP, props.mr),
    resolveSurfaceClasses(props.surface as A4SurfaceTone | undefined),
    border,
    props.divideY === true && "divide-y divide-border/35",
    rounded,
    overflow,
    (hasClick || props.as === "button") &&
      "group min-h-7 cursor-pointer text-left transition-colors",
    props.hoverable === true && "transition-colors hover:bg-accent/45",
    props.highlighted === true && "bg-accent/40 ring-1 ring-inset ring-ring/60",
  );
}

export function resolveTextClassName(props: Readonly<Record<string, unknown>>): string {
  const size = props.size as A4TextSize | undefined;
  const tone = props.tone as A4Tone | undefined;
  const sizeClass =
    size === "sm"
      ? "text-sm"
      : size === "2xs"
        ? "text-2xs"
        : size === "3xs"
          ? "text-3xs"
          : "text-xs";
  const weightClass =
    props.weight === "semibold"
      ? "font-semibold"
      : props.weight === "medium"
        ? "font-medium"
        : undefined;
  const toneClass =
    tone === "muted"
      ? "text-muted-foreground"
      : tone === "subtle"
        ? "text-muted-foreground/65"
        : tone === "success"
          ? "text-success-foreground"
          : tone === "info"
            ? "text-info-foreground"
            : tone === "warning"
              ? "text-warning-foreground"
              : tone === "error"
                ? "text-error-foreground"
                : tone === "metric-input"
                  ? "text-metric-input"
                  : tone === "metric-output"
                    ? "text-metric-output"
                    : tone === "metric-hit"
                      ? "text-metric-hit"
                      : tone === "metric-anomaly"
                        ? "text-metric-anomaly"
                        : "text-foreground/95";
  const widthPreset =
    props.widthPreset === "diff-sign"
      ? "inline-block w-3 shrink-0"
      : props.widthPreset === "line-num"
        ? "inline-block w-7 shrink-0"
        : props.widthPreset === "tok-col"
          ? "inline-block w-12 shrink-0"
          : props.widthPreset === "model-name"
            ? "inline-block max-w-36"
            : undefined;
  const alignClass =
    props.align === "right" ? "text-right" : props.align === "center" ? "text-center" : undefined;
  const wrapClass =
    props.wrap === "pre-wrap"
      ? "whitespace-pre-wrap break-words"
      : props.wrap === "break-all"
        ? "whitespace-pre-wrap break-all"
        : undefined;
  const leadingClass =
    props.leading === "none"
      ? "leading-none"
      : props.leading === "snug"
        ? "leading-snug"
        : props.leading === "relaxed"
          ? "leading-relaxed"
          : undefined;

  return cn(
    props.font === "mono" ? "font-mono" : "font-sans",
    sizeClass,
    weightClass,
    toneClass,
    widthPreset,
    alignClass,
    props.truncate === true && "block min-w-0 truncate",
    wrapClass,
    props.tabularNums === true && "tabular-nums",
    props.decoration === "wavy-error" &&
      "underline decoration-destructive/80 decoration-wavy underline-offset-4",
    props.decoration === "wavy-anomaly" &&
      "underline decoration-metric-anomaly/80 decoration-wavy underline-offset-4",
    props.selectAll === true && "select-all",
    props.selectNone === true && "select-none",
    leadingClass,
    lookupScale(ML_MAP, props.ml),
    lookupScale(MR_MAP, props.mr),
  );
}
