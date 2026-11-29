import { describe, it, expect, vi, afterEach } from "vitest";
import { createAIClient } from "../src/ai-client.js";
import { mk } from "./helpers/factory.js";

const workers = [];
class FakeWorker {
  constructor(){
    this.postMessage = vi.fn();
    this.terminate = vi.fn();
    workers.push(this);
  }
  reply(data){ this.onmessage({ data: data }); }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  workers.length = 0;
});

describe("后台 AI", () => {
  function installWorker(){
    vi.stubGlobal("Worker", FakeWorker);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ai");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    return createAIClient("worker source");
  }

  it("只向 Worker 发送公开局面，并回传结果和搜索统计", () => {
    const client = installWorker(), done = vi.fn(), stats = {};
    const game = mk([[0, 2], [25, 1, false]], [[8, 5]]);
    client.pick(game, 0, { seed: "worker", stats: stats }, done);
    const request = workers[0].postMessage.mock.calls[0][0];
    expect(request.game.board[25]).toMatchObject({ rv: false, c: null, t: null });
    expect(game.board[25]).toMatchObject({ c: "r", t: 1 });
    expect(done).not.toHaveBeenCalled();
    workers[0].reply({ id: request.id, action: { kind: "flip", i: 25 }, stats: { nodes: 10 } });
    expect(done).toHaveBeenCalledWith({ kind: "flip", i: 25 });
    expect(stats.nodes).toBe(10);
    expect(client.isPending()).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:ai");
  });

  it("取消计算后忽略旧响应和旧错误，不破坏新请求", () => {
    const client = installWorker(), first = vi.fn(), second = vi.fn();
    const game = mk([[0, 2]], [[1, 11]]);
    client.pick(game, 0, {}, first);
    const oldWorker = workers[0], oldRequest = oldWorker.postMessage.mock.calls[0][0];
    client.cancel();
    expect(oldWorker.terminate).toHaveBeenCalled();
    client.pick(game, 0, {}, second);
    oldWorker.reply({ id: oldRequest.id, action: { kind: "flip", i: 0 } });
    oldWorker.onerror({});
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    const request = workers[1].postMessage.mock.calls[0][0];
    workers[1].reply({ id: request.id, action: { from: 0, to: 1, kind: "capture" } });
    expect(second).toHaveBeenCalledOnce();
  });

  it("Worker 失败时使用本地算法回退，结果仍是合法着法", () => {
    const client = installWorker(), done = vi.fn();
    client.pick(mk([[0, 2]], [[1, 11]]), 0, { deterministic: true }, done);
    workers[0].onerror({ preventDefault: vi.fn() });
    expect(done).toHaveBeenCalledWith({ from: 0, to: 1, kind: "capture" });
    expect(workers[0].terminate).toHaveBeenCalled();
    expect(client.isPending()).toBe(false);
  });

  it("未打包或不支持 Worker 的环境可同步运行", () => {
    const client = createAIClient(""), done = vi.fn();
    client.pick(mk([[0, 2]], [[1, 11]]), 0, { deterministic: true }, done);
    expect(done).toHaveBeenCalledWith({ from: 0, to: 1, kind: "capture" });
  });
});
