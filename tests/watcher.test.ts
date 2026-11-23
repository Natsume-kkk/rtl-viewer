// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CachedFile, ExternalWatchContext } from "../src/app/watcher";
import type { TabManager } from "../src/editor/tabs";
import type { IpInfo } from "../src/parser";
import { createFactsScheduler } from "../src/app/facts-scheduler";
import { analyzeFileFacts } from "../src/analysis/facts";

vi.mock("../src/ipc", () => ({
  scanFolder: vi.fn(),
  readFile: vi.fn(),
  fileStates: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTabManager(open: Record<string, { dirty: boolean }> = {}) {
  return {
    findTab: (path: string) => open[path],
    isSaving: vi.fn(() => false),
    reloadFromDisk: vi.fn(),
    markExternalChanged: vi.fn(),
  } as unknown as TabManager & { markExternalChanged: ReturnType<typeof vi.fn> };
}

interface Ctx extends ExternalWatchContext {
  ipsList: IpInfo[];
  constraintsList: string[];
}

function makeCtx(overrides: Partial<ExternalWatchContext> = {}): Ctx {
  const ctx: Ctx = {
    folder: () => "D:/proj",
    contents: new Map<string, CachedFile>(),
    structures: new Map(),
    ipsList: [],
    constraintsList: [],
    ips() {
      return ctx.ipsList;
    },
    setIps(ips) {
      ctx.ipsList = ips;
    },
    constraints() {
      return ctx.constraintsList;
    },
    setConstraints(constraints) {
      ctx.constraintsList = constraints;
    },
    tabs: [],
    hint: vi.fn(),
    markResultsStale: vi.fn(),
    onFilesChanged: vi.fn(),
    updateStructure: vi.fn(),
    rebuildIndex: vi.fn(),
    renderTree: vi.fn(),
    ...overrides,
  };
  return ctx;
}

const XCI_CONTENT =
  "<spirit:vendor>xilinx.com</spirit:vendor><spirit:library>ip</spirit:library>" +
  "<spirit:name>clk_wiz</spirit:name><spirit:version>6.0</spirit:version>";

it("重新扫描成功后清除此前未能载入的文件和目录", async () => {
  const { createExternalWatcher, mocks } = await setup();
  const file = "D:/proj/new.v", onScanIssues = vi.fn();
  const watcher = createExternalWatcher(makeCtx({ onScanIssues }));
  mocks.scanFolder.mockResolvedValueOnce({ hdl: [file], xci: [], con: [], issues: [{ file: "D:/proj/dir", reason: "denied" }] })
    .mockResolvedValue({ hdl: [file], xci: [], con: [] });
  mocks.readFile.mockRejectedValueOnce(new Error("failed")).mockResolvedValue({ content: "module top; endmodule", encoding: "utf8", mtime: 1 });
  watcher.start();
  await vi.advanceTimersByTimeAsync(4000);
  expect(onScanIssues.mock.lastCall?.[0]).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(16000);
  expect(onScanIssues).toHaveBeenLastCalledWith([]);
  watcher.stop();
});

async function setup() {
  vi.clearAllMocks();
  vi.resetModules();
  vi.useFakeTimers();
  const ipc = await import("../src/ipc");
  const { createExternalWatcher } = await import("../src/app/watcher");
  const mocks = {
    scanFolder: vi.mocked(ipc.scanFolder),
    readFile: vi.mocked(ipc.readFile),
    fileStates: vi.mocked(ipc.fileStates),
  };
  mocks.scanFolder.mockResolvedValue({ hdl: [], xci: [], con: [] });
  return { createExternalWatcher, mocks };
}

describe("createExternalWatcher", () => {
  it("一轮外部修改、新增和删除完成后只通知一次，后续无变化不重复通知", async () => {
    const { createExternalWatcher, mocks } = await setup();
    const ctx = makeCtx();
    for (const name of ["a", "b"]) {
      ctx.contents.set(`D:/proj/${name}.v`, { content: `module ${name}; endmodule`, encoding: "utf8", mtime: 1 });
      ctx.structures.set(`D:/proj/${name}.v`, []);
    }
    mocks.fileStates.mockResolvedValueOnce([2, null]).mockResolvedValue([2, 2]);
    mocks.scanFolder.mockResolvedValue({ hdl: ["D:/proj/a.v", "D:/proj/c.v"], xci: [], con: [] });
    mocks.readFile.mockImplementation(async file => ({ content: `module ${file.endsWith("a.v") ? "changed" : "c"}; endmodule`, encoding: "utf8", mtime: 2 }));
    const observed: string[][] = [];
    const queue = createFactsScheduler({
      files: () => [...ctx.contents].map(([file, value]) => ({ file, content: value.content })),
      projectFiles: () => [...ctx.contents.keys()], priorityFile: () => undefined,
      result() {}, progress() {}, complete() {},
    }, async (file, content) => ({ fingerprint: content, facts: analyzeFileFacts(file, content), diagnostics: [] }));
    await queue.start();
    vi.mocked(ctx.onFilesChanged).mockImplementation(() => { observed.push([...ctx.contents.keys()]); void queue.start(); });
    const watcher = createExternalWatcher(ctx); watcher.start();
    await vi.advanceTimersByTimeAsync(8000); watcher.stop();
    expect(observed).toEqual([["D:/proj/a.v", "D:/proj/c.v"]]);
    expect(ctx.contents.get("D:/proj/a.v")?.content).toContain("changed");
    expect(queue.values().map(item => item.definitions[0].name)).toEqual(["changed", "c"]);
    expect(queue.get("D:/proj/b.v")).toBeUndefined();
    queue.dispose();
  });
  it("变更后目录扫描仍在等待时切工程，不通知旧轮次", async () => {
    const { createExternalWatcher, mocks } = await setup();
    const ctx = makeCtx();
    ctx.contents.set("D:/proj/a.v", { content: "module a; endmodule", encoding: "utf8", mtime: 1 });
    mocks.fileStates.mockResolvedValue([2]);
    mocks.readFile.mockResolvedValue({ content: "module changed; endmodule", encoding: "utf8", mtime: 2 });
    const gate = deferred<{ hdl: string[]; xci: string[]; con: string[] }>();
    mocks.scanFolder.mockReturnValue(gate.promise);
    const watcher = createExternalWatcher(ctx); watcher.start();
    await vi.advanceTimersByTimeAsync(4000);
    watcher.stop();
    gate.resolve({ hdl: [], xci: [], con: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.onFilesChanged).not.toHaveBeenCalled();
  });
  it("换工程后旧文件读取失败也不能继续过滤新工程的 IP", async () => {
    const { createExternalWatcher, mocks } = await setup();
    let folder = "D:/old";
    const ctx = makeCtx({ folder: () => folder });
    const gate = deferred<{ content: string; encoding: string; mtime: number }>();
    mocks.scanFolder.mockResolvedValueOnce({ hdl: ["D:/old/a.v"], xci: [], con: [] });
    mocks.readFile.mockReturnValueOnce(gate.promise);
    const watcher = createExternalWatcher(ctx); watcher.start();
    await vi.advanceTimersByTimeAsync(4000);
    watcher.stop(); folder = "D:/new";
    ctx.ipsList = [{ file: "D:/new/ip.xci" } as IpInfo];
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      gate.reject(new Error("old read failed")); await vi.advanceTimersByTimeAsync(0);
      expect(ctx.ipsList.map(ip => ip.file)).toEqual(["D:/new/ip.xci"]);
      expect(ctx.renderTree).not.toHaveBeenCalled();
    } finally { errorLog.mockRestore(); }
  });
  it("停止及换工程使在飞目录扫描失效，恢复后新轮次正常运行", async () => {
    const { createExternalWatcher, mocks } = await setup();
    let folder = "D:/old";
    const ctx = makeCtx({ folder: () => folder });
    const gate = deferred<{ hdl: string[]; xci: string[]; con: string[] }>();
    mocks.scanFolder.mockReturnValueOnce(gate.promise);
    const watcher = createExternalWatcher(ctx); watcher.start();
    await vi.advanceTimersByTimeAsync(4000);
    watcher.stop(); folder = "D:/new"; watcher.start();
    await vi.advanceTimersByTimeAsync(4000);
    expect(mocks.scanFolder).toHaveBeenCalledTimes(2);
    gate.resolve({ hdl: ["D:/old/old.v"], xci: [], con: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.readFile).not.toHaveBeenCalled(); expect(ctx.contents.size).toBe(0);
    watcher.stop(); await vi.advanceTimersByTimeAsync(16000);
    expect(mocks.scanFolder).toHaveBeenCalledTimes(2);
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("单轮 poll 未完成时后续轮次直接跳过，完成后恢复轮询", async () => {
    const { createExternalWatcher, mocks } = await setup();
    const ctx = makeCtx();
    ctx.contents.set("D:/proj/a.v", { content: "module a; endmodule", encoding: "utf8", mtime: 1 });
    const gate = deferred<(number | null)[]>();
    mocks.fileStates.mockReturnValue(gate.promise);
    createExternalWatcher(ctx).start();

    await vi.advanceTimersByTimeAsync(4000);
    expect(mocks.fileStates).toHaveBeenCalledTimes(1);
    // 第一轮仍挂在 fileStates 上，后续两轮被守卫跳过
    await vi.advanceTimersByTimeAsync(8000);
    expect(mocks.fileStates).toHaveBeenCalledTimes(1);

    // mtime 未变，第一轮完成；下一轮正常发起
    gate.resolve([1]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(mocks.fileStates).toHaveBeenCalledTimes(2);
  });

  it("目录 diff 在飞时后续轮次被跳过，新 xci 不会被重复 push", async () => {
    const { createExternalWatcher, mocks } = await setup();
    const ctx = makeCtx();
    const gate = deferred<{ hdl: string[]; xci: string[]; con: string[] }>();
    mocks.scanFolder.mockReturnValue(gate.promise);
    mocks.readFile.mockResolvedValue({ content: XCI_CONTENT, encoding: "utf8", mtime: 5 });
    createExternalWatcher(ctx).start();

    // 第 1 轮进入 rescanFolderDiff 并挂在 scanFolder 上；之后 4 轮全部触发但被守卫跳过，
    // 其中第 5 轮（watchPollCount 语义上）若无守卫会发起第二个并发 rescan
    await vi.advanceTimersByTimeAsync(4000 * 5);
    expect(mocks.scanFolder).toHaveBeenCalledTimes(1);

    gate.resolve({ hdl: [], xci: ["D:/proj/ip/clk_wiz.xci"], con: [] });
    await vi.advanceTimersByTimeAsync(4000);
    expect(ctx.ips().map((i) => i.file)).toEqual(["D:/proj/ip/clk_wiz.xci"]);
    expect(mocks.readFile).toHaveBeenCalledTimes(1);
    expect(mocks.readFile).toHaveBeenCalledWith("D:/proj/ip/clk_wiz.xci");

    // 下一轮目录 diff 看到同一 xci，已在 knownXci 中，不再读取也不重复 push
    mocks.scanFolder.mockResolvedValue({ hdl: [], xci: ["D:/proj/ip/clk_wiz.xci"], con: [] });
    await vi.advanceTimersByTimeAsync(4000 * 4);
    expect(ctx.ips()).toHaveLength(1);
    expect(mocks.readFile).toHaveBeenCalledTimes(1);
  });

  it("已打开文件被外部删除：保留缓冲区并打警示徽章，不重建索引", async () => {
    const { createExternalWatcher, mocks } = await setup();
    const tabs = makeTabManager({ "D:/proj/a.v": { dirty: true } });
    const ctx = makeCtx({ tabs: [tabs] });
    ctx.contents.set("D:/proj/a.v", { content: "module a; endmodule", encoding: "utf8", mtime: 1 });
    ctx.structures.set("D:/proj/a.v", []);
    mocks.fileStates.mockResolvedValue([null]);
    createExternalWatcher(ctx).start();

    await vi.advanceTimersByTimeAsync(4000);
    expect(tabs.markExternalChanged).toHaveBeenCalledWith("D:/proj/a.v", true);
    expect(ctx.contents.has("D:/proj/a.v")).toBe(true);
    expect(ctx.structures.has("D:/proj/a.v")).toBe(true);
    expect(vi.mocked(ctx.rebuildIndex)).not.toHaveBeenCalled();
    expect(vi.mocked(ctx.renderTree)).not.toHaveBeenCalled();
    expect(vi.mocked(ctx.markResultsStale)).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4000);
    expect(ctx.onFilesChanged).toHaveBeenCalledTimes(1);
  });

  it("未打开文件被外部删除：从缓存与索引移除并重建", async () => {
    const { createExternalWatcher, mocks } = await setup();
    const ctx = makeCtx();
    ctx.contents.set("D:/proj/a.v", { content: "module a; endmodule", encoding: "utf8", mtime: 1 });
    ctx.structures.set("D:/proj/a.v", []);
    mocks.fileStates.mockResolvedValue([null]);
    createExternalWatcher(ctx).start();

    await vi.advanceTimersByTimeAsync(4000);
    expect(ctx.contents.has("D:/proj/a.v")).toBe(false);
    expect(ctx.structures.has("D:/proj/a.v")).toBe(false);
    expect(vi.mocked(ctx.rebuildIndex)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ctx.renderTree)).toHaveBeenCalledTimes(1);
  });
});
describe("扫描与重载一致性", () => {
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
  it("增量排除网表头，未变化不反复读入；文件改回 RTL 后重新纳入", async () => {
    const {createExternalWatcher,mocks}=await setup();
    const ctx=makeCtx(), path="D:/proj/results/custom.v";
    mocks.scanFolder.mockResolvedValue({hdl:[path,"D:/proj/post_synth_funcsim.v"],xci:[],con:[]});
    mocks.readFile.mockResolvedValue({content:"// Command : write_verilog -mode funcsim custom.v\nmodule top; endmodule",encoding:"utf8",mtime:1});
    mocks.fileStates.mockResolvedValue([1]);
    const watcher=createExternalWatcher(ctx); watcher.start();
    await vi.advanceTimersByTimeAsync(20000);
    expect(ctx.structures.size).toBe(0); expect(mocks.readFile).toHaveBeenCalledTimes(1);
    mocks.fileStates.mockResolvedValue([2]);
    mocks.readFile.mockResolvedValue({content:"module rtl; endmodule",encoding:"utf8",mtime:2});
    await vi.advanceTimersByTimeAsync(16000); watcher.stop();
    expect(ctx.structures.get(path)?.[0].name).toBe("rtl");
  });
  it("creating an XCI excludes its generated HDL consistently with cold scan", async () => {
    const { createExternalWatcher, mocks } = await setup();
    const { scanStructure } = await import("../src/parser");
    const ctx=makeCtx(); const path="D:/proj/ip/core.v", xci="D:/proj/ip/core.xci";
    ctx.contents.set(path,{content:"module core; endmodule",encoding:"utf8",mtime:1});
    ctx.structures.set(path,scanStructure(ctx.contents.get(path)!.content,path));
    mocks.fileStates.mockResolvedValue([1]);
    mocks.scanFolder.mockResolvedValue({hdl:[path],xci:[xci],con:[]});
    mocks.readFile.mockResolvedValue({content:XCI_CONTENT,encoding:"utf8",mtime:2});
    const watcher=createExternalWatcher(ctx); watcher.start(); await vi.advanceTimersByTimeAsync(4000); watcher.stop();
    expect(ctx.ips()).toHaveLength(1);
    expect(ctx.structures.has(path)).toBe(false);
  });
  it("an older external read cannot overwrite a more recent completed local save", async () => {
    const { createExternalWatcher,mocks }=await setup();
    const path="D:/proj/a.v", tab={dirty:false}; const manager=makeTabManager({[path]:tab});
    const ctx=makeCtx({tabs:[manager]});
    ctx.contents.set(path,{content:"base",encoding:"utf8",mtime:100});
    mocks.fileStates.mockResolvedValue([150]);
    const gate=deferred<{content:string;encoding:string;mtime:number}>(); mocks.readFile.mockReturnValue(gate.promise);
    const watcher=createExternalWatcher(ctx); watcher.start(); await vi.advanceTimersByTimeAsync(4000);
    // The user's newer save completes while this read result is in flight.
    ctx.contents.set(path,{content:"new local save",encoding:"utf8",mtime:200});
    gate.resolve({content:"old external snapshot",encoding:"utf8",mtime:150}); await vi.advanceTimersByTimeAsync(0); watcher.stop();
    expect(manager.reloadFromDisk).not.toHaveBeenCalled();
  });
});
