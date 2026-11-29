import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { installDomStub } from "./helpers/dom-stub.js";
import * as state from "../src/state.js";
import { allActions } from "../src/rules.js";

const workers = [];
class FakeWorker {
  constructor(){
    this.terminate = vi.fn();
    workers.push(this);
  }
  postMessage(request){ this.request = request; }
  complete(){
    const action = allActions(state.getGame(), state.getGame().turn)[0];
    this.onmessage({ data: { id: this.request.id, action: action } });
  }
}

beforeAll(async () => {
  installDomStub();
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("__AI_WORKER_SOURCE__", "worker source");
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ai");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  await import("../src/main.js");
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("后台行棋与界面状态", () => {
  it("自动和单步等待计算完成后才落子，切换模式会取消旧计算", () => {
    const document = globalThis.document;
    document.getElementById("mAiAi").click();
    vi.advanceTimersByTime(800);
    expect(workers).toHaveLength(1);
    expect(state.getActions()).toHaveLength(0);
    workers[0].complete();
    expect(state.getActions()).toHaveLength(1);

    document.getElementById("bStep").click();
    expect(state.getAiPaused()).toBe(true);
    expect(state.getActions()).toHaveLength(1);
    expect(document.getElementById("bStep").disabled).toBe(true);
    workers[0].complete();
    expect(state.getActions()).toHaveLength(2);
    expect(document.getElementById("bStep").disabled).toBe(false);
    vi.advanceTimersByTime(3000);
    expect(state.getActions()).toHaveLength(2);

    document.getElementById("bStep").click();
    document.getElementById("mPvp").click();
    expect(workers[0].terminate).toHaveBeenCalled();
    workers[0].complete();
    expect(state.getActions()).toHaveLength(0);
    expect(state.getMode()).toBe("pvp");
  });

  it("自动思考期间仍能切到单步，并丢弃被取消的自动结果", () => {
    const document = globalThis.document, previousWorkers = workers.length;
    document.getElementById("mAiAi").click();
    vi.advanceTimersByTime(800);
    const automatic = workers[previousWorkers];
    expect(document.getElementById("bStep").disabled).toBe(false);
    document.getElementById("bStep").click();
    expect(automatic.terminate).toHaveBeenCalled();
    expect(state.getAiPaused()).toBe(true);
    automatic.complete();
    expect(state.getActions()).toHaveLength(0);
    workers[previousWorkers + 1].complete();
    expect(state.getActions()).toHaveLength(1);
    vi.advanceTimersByTime(3000);
    expect(state.getActions()).toHaveLength(1);
    document.getElementById("mPvp").click();
  });
});
