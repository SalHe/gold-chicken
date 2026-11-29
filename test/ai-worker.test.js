import { describe, it, expect } from "vitest";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { aiPick, cloneG } from "../src/ai.js";
import { mk } from "./helpers/factory.js";

describe("打包后的 AI Worker", () => {
  it("真实后台线程能计算屏蔽暗棋身份的局面，结果与本地一致", async () => {
    const bundled = await build({
      entryPoints: ["src/ai-worker.js"], bundle: true, format: "iife", write: false
    });
    const worker = new Worker(`
      const { parentPort } = require("node:worker_threads");
      globalThis.postMessage = function(data){ parentPort.postMessage(data); };
      parentPort.on("message", function(data){ globalThis.onmessage({ data: data }); });
      ${bundled.outputFiles[0].text}
    `, { eval: true });
    try {
      const game = mk([[0, 2], [27, 10], [25, 1, false]], [[8, 5], [19, 9]], {
        caps: { r: [3, 4, 5, 6, 7, 8, 9, 11, 12], b: [1, 2, 3, 4, 6, 7, 8, 10, 11, 12] }
      });
      const response = new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      worker.postMessage({ id: 7, game: cloneG(game, true), player: 0, options: { seed: "thread" } });
      const result = await response;
      expect(result.error).toBeUndefined();
      expect(result.id).toBe(7);
      expect(result.action).toEqual(aiPick(game, 0, { seed: "thread" }));
      expect(result.stats.depth).toBeGreaterThanOrEqual(2);
    } finally {
      await worker.terminate();
    }
  });
});
