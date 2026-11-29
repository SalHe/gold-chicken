import { describe, it, expect, vi } from "vitest";
import { aiPick, evalPos } from "../src/ai.js";
import { createRandom } from "../src/random.js";
import { allActions } from "../src/rules.js";
import { createOpening } from "../tools/ai-benchmark.mjs";
import { mk, xy2i } from "./helpers/factory.js";

function hiddenEnding(){
  return mk(
    [[xy2i(1, 1), 2], [xy2i(4, 7), 10], [xy2i(2, 7), 1, false]],
    [[xy2i(1, 3), 5], [xy2i(4, 5), 9]],
    { caps: { r: [3, 4, 5, 6, 7, 8, 9, 11, 12], b: [1, 2, 3, 4, 6, 7, 8, 10, 11, 12] } }
  );
}

describe("可复现的 AI", () => {
  it("确定性模式的开局、即时获胜、普通搜索和摆局回退都不读取全局随机数", () => {
    const random = vi.spyOn(Math, "random").mockImplementation(() => { throw new Error("全局随机数"); });
    try {
      const opening = createOpening("opening");
      const fallback = mk([[0, 1, false]], [[27, 12, false]], { pcolor: [null, null], firstFlip: false });
      const instant = mk([[0, 2]], [[1, 11]]);
      for (const game of [opening, fallback, instant, hiddenEnding()]){
        const first = aiPick(game, 0, { deterministic: true });
        expect(aiPick(game, 0, { deterministic: true })).toEqual(first);
      }
      expect(random).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
    }
  });

  it("固定种子可重放开局和选着，不同种子保留变化", () => {
    const opening = createOpening("board");
    expect(createOpening("board")).toEqual(opening);
    expect(createOpening("other")).not.toEqual(opening);
    const choices = new Set();
    for (let seed = 0; seed < 8; seed++){
      const first = aiPick(opening, 0, { seed: seed });
      expect(aiPick(opening, 0, { seed: seed })).toEqual(first);
      choices.add(JSON.stringify(first));
    }
    expect(choices.size).toBeGreaterThan(1);
    const firstRandom = createRandom("seed"), secondRandom = createRandom("seed");
    expect(Array.from({ length: 10 }, () => firstRandom()))
      .toEqual(Array.from({ length: 10 }, () => secondRandom()));
  });
});

describe("带预算的暗棋搜索", () => {
  it("仍有暗棋时会完成多步搜索，且不会修改源局面", () => {
    const game = hiddenEnding(), stats = {}, before = structuredClone(game);
    const action = aiPick(game, 0, { deterministic: true, stats: stats });
    expect(allActions(game, 0)).toContainEqual(action);
    expect(stats.phase).toBe("hidden");
    expect(stats.depth).toBeGreaterThanOrEqual(2);
    expect(stats.nodes).toBeGreaterThan(0);
    expect(stats.nodes).toBeLessThanOrEqual(6000);
    expect(game).toEqual(before);
  });

  it("预算耗尽会回退到完整的一步结果", () => {
    const game = hiddenEnding(), stats = {};
    const fallback = aiPick(game, 0, { depth: 1, deterministic: true });
    expect(aiPick(game, 0, { budget: 1, deterministic: true, stats: stats })).toEqual(fallback);
    expect(stats.aborted).toBe(true);
    expect(stats.nodes).toBeLessThanOrEqual(1);
    expect(stats.depth).toBe(1);
  });

  it("全明搜索也遵守整个迭代过程的总节点预算", () => {
    const game = mk([[0, 2], [27, 10]], [[8, 5], [19, 9]]), stats = {};
    const action = aiPick(game, 0, { budget: 40, depth: 8, deterministic: true, stats: stats });
    expect(allActions(game, 0)).toContainEqual(action);
    expect(stats.nodes).toBeLessThanOrEqual(40);
    expect(stats.aborted).toBe(true);
  });
});

describe("残局和地形估值", () => {
  it("单龙残局会根据真实行棋方区分立即取胜与守和", () => {
    const game = mk([[0, 1]], [[1, 4]]);
    expect(evalPos(game, "r")).toBeGreaterThan(1e6);
    game.turn = 1;
    expect(evalPos(game, "r")).toBe(0);
  });

  it("无法在剩余无吃子手数内兑现的表胜不会被当成必胜", () => {
    const game = mk([[xy2i(2, 3), 1]], [[xy2i(3, 1), 4]]);
    expect(evalPos(game, "r")).toBeGreaterThan(1e6);
    game.noCap = 59;
    expect(evalPos(game, "r")).toBe(0);
  });

  it("最后一手压住对方会先触发无吃子判和，直接吃子获胜则不受影响", () => {
    const pressing = mk([[9, 1]], [[13, 4]], { noCap: 59 });
    expect(evalPos(pressing, "r")).toBe(0);
    const capturing = mk([[0, 1]], [[1, 4]], { noCap: 59 });
    expect(evalPos(capturing, "r")).toBeGreaterThan(1e6);
  });

  it("只互换颜色不改变地形和进攻方向的评分", () => {
    const game = mk([[12, 3], [15, 6], [xy2i(2, 6), 1]], [[xy2i(2, 7), 10]]);
    const swapped = structuredClone(game);
    for (const piece of swapped.board){
      if (piece) piece.c = piece.c === "r" ? "b" : "r";
    }
    swapped.pcolor = ["b", "r"];
    expect(evalPos(game, "r")).toBeCloseTo(evalPos(swapped, "b"), 10);
  });
});
