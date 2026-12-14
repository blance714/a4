import { CpuIcon } from "lucide-react";
import { createElement, useRef, useState } from "react";
import { describe, expect, it } from "vite-plus/test";

import realPluginBundle from "../../../../a4-plugins/a4-context-inspector/ui.mjs?raw";
import { resolveA4RequestUrl } from "../a4Plugins/client";
import { compileA4UiWorkerBootstrapSource } from "./moduleRewrite";
import { createA4WorkerReconciler } from "./reconciler";
import { Badge, Box, Button, Input, Text, Tooltip, type A4InputHandle } from "./sdkRuntime";
import {
  applyA4UiMutationOps,
  EMPTY_A4_REMOTE_TREE,
  type A4RemoteTreeNode,
  type A4RemoteTreeState,
} from "./treeStore";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(() => {
      queueMicrotask(resolve);
    });
  });
}

function findElementsByTag(
  tree: A4RemoteTreeState,
  tag: string,
): Array<Extract<A4RemoteTreeNode, { kind: "element" }>> {
  return Object.values(tree.nodes).filter(
    (node): node is Extract<A4RemoteTreeNode, { kind: "element" }> =>
      node.kind === "element" && node.tag === tag,
  );
}

describe("@a4/ui Web Worker Reconciler & Protocol", () => {
  it("reconciles semantic components, Tooltip JSX slots, lucide-react SVGs, and controlled Input seq watermarks", async () => {
    let tree = EMPTY_A4_REMOTE_TREE;
    const imperatives: Array<{ readonly nodeId: number; readonly command: string }> = [];

    const reconciler = createA4WorkerReconciler({
      onCommit(ops) {
        tree = applyA4UiMutationOps(tree, ops);
      },
      onImperative(nodeId, command) {
        imperatives.push({ nodeId, command });
      },
    });

    function SamplePluginPanel() {
      const [query, setQuery] = useState("init");
      const inputRef = useRef<A4InputHandle>(null);

      return (
        <Box direction="column" gap={2}>
          <Tooltip label={<Badge tone="info">Hover card for {query}</Badge>}>
            <Box direction="row" align="center" gap={1}>
              <CpuIcon className="size-3.5 shrink-0 text-info-foreground" />
              <Text font="mono">{query}</Text>
            </Box>
          </Tooltip>
          <Input ref={inputRef} value={query} onChange={(event) => setQuery(event.target.value)} />
          <Button
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            Clear
          </Button>
        </Box>
      );
    }

    reconciler.render(<SamplePluginPanel />);
    await flushMicrotasks();

    // Tooltip JSX prop reconciled into virtual <a4-slot name="label"> without DataCloneError
    const slots = findElementsByTag(tree, "a4-slot");
    expect(slots.map((s) => s.props.name)).toEqual(["trigger", "label"]);

    // lucide-react <CpuIcon /> reconciled as allowed static <svg>
    const svgs = findElementsByTag(tree, "svg");
    expect(svgs).toHaveLength(1);
    expect(svgs[0]?.props.className).toBe("size-3.5 shrink-0 text-info-foreground");

    // Simulate user typing on host with sequence watermark seq=3
    const inputs = findElementsByTag(tree, "a4-input");
    expect(inputs).toHaveLength(1);
    const inputNode = inputs[0]!;
    expect(inputNode.props.value).toBe("init");

    reconciler.dispatchEvent(inputNode.id, "onChange", { value: "read_file", seq: 3 });
    await flushMicrotasks();

    const updatedInput = findElementsByTag(tree, "a4-input")[0]!;
    expect(updatedInput.props.value).toBe("read_file");
    expect(updatedInput.props.__ackSeq).toBe(3);

    // Simulate developer programmatic Clear + inputRef.current.focus()
    const clearBtn = findElementsByTag(tree, "a4-button")[0]!;
    reconciler.dispatchEvent(clearBtn.id, "onClick");
    await flushMicrotasks();

    const clearedInput = findElementsByTag(tree, "a4-input")[0]!;
    expect(clearedInput.props.value).toBe("");
    expect(clearedInput.props.__ackSeq).toBe(3);
    expect(imperatives).toEqual([{ nodeId: inputNode.id, command: "focus" }]);

    reconciler.unmount();
  });

  it("rejects raw HTML tags like <div> with an actionable @a4/ui developer hint", async () => {
    const errors: string[] = [];
    const reconciler = createA4WorkerReconciler({
      onCommit() {},
      onImperative() {},
      onError(err) {
        errors.push(err instanceof Error ? err.message : String(err));
      },
    });

    reconciler.render(createElement("div", null, "Wild HTML"));
    await flushMicrotasks();

    expect(errors.some((msg) => msg.includes("Raw HTML element <div> is not allowed"))).toBe(true);
    expect(errors.some((msg) => msg.includes("Use <Box>"))).toBe(true);
    reconciler.unmount();
  });

  it("compiles plugin ui.mjs into a single-'self'-import Worker bootstrap without blob sub-imports", () => {
    const sample = [
      'import React, { useState, useEffect as useEff } from "react";',
      "import * as Ui from '@a4/ui';",
      'import { jsx } from "react/jsx-runtime";',
      "const literal = 'import { Box } from \"@a4/ui\"; export default fake;';",
      "const tpl = `prefix ${1 + 1} export default nope`;",
      'const rx = /import "react" [\'"{]/gu;',
      "function Demo() { return jsx(Ui.Box, {}); }",
      "var ui_default = Ui.definePanel(Demo);",
      "export { ui_default as default };",
    ].join("\n");

    const compiled = compileA4UiWorkerBootstrapSource(
      sample,
      "t3code://app/assets/workerHarness-test.js",
    );

    // Only one static ES module import, targeting 'self' (Desktop CSP script-src 'self' safe)
    const staticImports = [...compiled.matchAll(/^\s*import\s+["']([^"']+)["']/gmu)].map(
      (m) => m[1],
    );
    expect(staticImports).toEqual(["t3code://app/assets/workerHarness-test.js"]);
    expect(compiled).not.toContain("blob:");
    expect(compiled).toContain(
      "const literal = 'import { Box } from \"@a4/ui\"; export default fake;';",
    );
    expect(compiled).toContain("const tpl = `prefix ${1 + 1} export default nope`;");
    expect(compiled).toContain("export { ui_default as default }; __a4DefaultPanel = ui_default;");
    expect(compiled).toContain("__a4BootWorkerPanel(__a4DefaultPanel);");

    // Reject unbundled external packages with an actionable hint
    expect(() =>
      compileA4UiWorkerBootstrapSource(
        'import axios from "axios"; export default function P() { return null; }',
        "t3code://app/assets/workerHarness-test.js",
      ),
    ).toThrow(/Unsupported import "axios"/u);

    // Compile the real a4-context-inspector/ui.mjs production bundle cleanly
    const compiledReal = compileA4UiWorkerBootstrapSource(
      realPluginBundle,
      "t3code://app/assets/workerHarness-prod.js",
    );
    expect(compiledReal).not.toContain('from "@a4/ui"');
    expect(compiledReal).not.toContain('from "react"');
    expect(compiledReal).not.toContain('from "lucide-react"');
    expect(compiledReal).not.toContain('from "react/jsx-runtime"');
    expect(compiledReal).toContain("__a4DefaultPanel = ui_default;");

    expect(
      resolveA4RequestUrl(
        "http://127.0.0.1:3773",
        "/api/a4/plugins/panel-bundle?pluginId=a4-context-inspector&panelId=context",
      ),
    ).toBe(
      "http://127.0.0.1:3773/api/a4/plugins/panel-bundle?pluginId=a4-context-inspector&panelId=context",
    );
  });
});
