import { definePlugin } from "@a4/sdk";

import { resolveAndAnalyzeThreadSnapshot } from "./analyzer.ts";

export default definePlugin({
  setup(ctx) {
    ctx.rpc.handle("inspectThread", async (_params, rpcCtx) => {
      if (!rpcCtx.threadSnapshot) {
        throw new Error("Thread projection snapshot is unavailable for this request.");
      }
      const report = await resolveAndAnalyzeThreadSnapshot({
        snapshot: rpcCtx.threadSnapshot,
        ...(rpcCtx.sessionDirs === undefined ? {} : { sessionDirs: rpcCtx.sessionDirs }),
      });
      return { report };
    });
  },
});
