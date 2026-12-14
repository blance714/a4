---
name: a4-plugin
description: Build full-stack A4 plugins using @a4/sdk (Node --permission Worker backend) and @a4/ui (Web Worker React Reconciler right-panel UI). Use when creating, migrating, or modifying plugins in a4-plugins/ or ~/.a4/plugins/.
---

# Authoring A4 Plugins (`@a4/sdk` + `@a4/ui`)

A4 plugins run **dual-sandboxed**:

1. **Backend (`entry: "./index.mjs"`)**: Runs inside a dedicated Node `worker_threads` isolate with `--permission`, zero `fetch`/`WebSocket`/`child_process` unless granted in `manifest.json`, and scoped `fs` / `sqlite` access.
2. **Frontend Right Panel (`panels[].uiEntry: "./ui.mjs"`)**: Runs inside a dedicated browser **Web Worker** using `@a4/ui`'s custom React 19 reconciler. `window`, `document`, `localStorage`, `navigator.clipboard`, `fetch`, and raw HTML tags (`<div>`, `<span>`, `<button>`, `<input>`) do **not** exist in the Worker—guaranteeing zero visual fragmentation with T3 Code and hard credential/DOM isolation.

Reference full-stack plugin: `a4-plugins/a4-context-inspector/`.

## 1. Directory Layout & TypeScript Config

```
a4-plugins/<plugin-id>/
├── manifest.json
├── tsconfig.ui.json     # Extends ../../a4-ui/tsconfig.plugin.json (lib: ["ES2023"], NO "DOM"!)
├── src/
│   ├── worker.ts        # Backend entry -> compiled to index.mjs
│   └── ui.tsx           # Frontend panel -> compiled to ui.mjs
├── index.mjs            # Built via `node scripts/build-a4-plugins.ts`
└── ui.mjs               # Built via `node scripts/build-a4-plugins.ts`
```

Always extend `a4-ui/tsconfig.plugin.json` for `src/ui.tsx`. Because `"DOM"` is intentionally omitted from `compilerOptions.lib`, accidental references to `window`, `document`, or `HTMLElement` fail at compile time in the IDE.

## 2. Manifest (`manifest.json`)

Declare `"ui.panel": "^1.0"` whenever `panels` is present, and `"orchestration.thread.read": "^1.0"` if your backend RPC handler needs `rpcCtx.threadSnapshot`:

```json
{
  "schema": 1,
  "id": "my-inspector",
  "name": "My Inspector",
  "version": "0.1.0",
  "entry": "./index.mjs",
  "capabilities": {
    "ui.panel": "^1.0",
    "orchestration.thread.read": "^1.0"
  },
  "panels": [
    {
      "id": "main",
      "title": "Inspector",
      "icon": "layers",
      "shortcut": "I",
      "commandTitle": "Open My Inspector",
      "searchTerms": ["inspector", "debug"],
      "uiEntry": "./ui.mjs"
    }
  ],
  "permissions": {
    "fs": [],
    "network": [],
    "subprocess": [],
    "secrets": []
  }
}
```

## 3. Backend Worker (`src/worker.ts`)

Register RPC methods with `ctx.rpc.handle(method, handler)`:

```ts
import { definePlugin } from "@a4/sdk";

export default definePlugin({
  setup(ctx) {
    ctx.rpc.handle("loadSummary", async (params, rpcCtx) => {
      return {
        threadId: rpcCtx.threadId ?? null,
        messageCount: rpcCtx.threadSnapshot?.messages.length ?? 0,
      };
    });
  },
});
```

## 4. Frontend Web Worker UI (`src/ui.tsx`) — Critical `@a4/ui` Rules

- **No raw HTML tags**: Never write `<div>`, `<span>`, `<button>`, `<input>`, or `<pre>`. Use `<Box>`, `<Text font="default" | "mono">`, `<Button>`, `<Input>`, `<Badge>`, `<Tabs>`, `<Alert>`, `<Tooltip>`, `<ScrollArea>`, `<CodeBlock>`, `<DiffBlock>`, `<ProgressBar>`, `<OverviewRuler>`, `<CopyButton>`, `<Separator>`, and `<Spinner>` from `@a4/ui`.
- **Icons work natively**: Import monochrome icons directly from `lucide-react` (static `<svg>` / `<path>` elements are permitted by the reconciler).
- **Standard controlled `<Input>`**: Write standard React `<Input value={query} onChange={(e) => setQuery(e.target.value)} />`. The host synchronizes keystrokes and IME composition automatically via sequence watermarks without cursor jumps, while honoring programmatic updates like `setQuery("")`.
- **Imperative `useRef` handles & Clipboard**:
  - Bind `const inputRef = useRef<A4InputHandle>(null)` to `<Input ref={inputRef} />` and call `inputRef.current?.focus()`, `.blur()`, or `.select()`.
  - Bind `const scrollRef = useRef<A4ScrollAreaHandle>(null)` to `<ScrollArea ref={scrollRef} />` and call `scrollRef.current?.scrollToItem(itemId)` or `.scrollToTop()`, or pass declarative `<ScrollArea scrollToItemId={targetId}>`.
  - For clipboard writes, render `<CopyButton text={...} />` or call `await copyText(str)` from `@a4/ui` (never `navigator.clipboard`).
- **Tooltips with JSX content**: Pass JSX directly to `<Tooltip label={<PreviewCard />}>...</Tooltip>`; `@a4/ui` converts `label` into a reconciled virtual slot connected to T3's `SharedTooltipProvider`.
- **Calling your backend Worker**: Use `const callRpc = usePluginRpc()` and `const { threadId, visible } = usePanelContext()`.

## 5. Building

Run `node scripts/build-a4-plugins.ts` to compile `src/worker.ts -> index.mjs` and `src/ui.tsx -> ui.mjs`.
