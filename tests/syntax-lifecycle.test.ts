// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { ProblemPanel } from "../src/ui/problems";
import { emptySyntaxCheckOptions, type SyntaxCheckResult } from "../src/ipc";
import { syntaxReportCsv, syntaxReportHtml } from "../src/app/syntax-report";
import { filePathKey, indexedFilePath } from "../src/file-path";
import { parseFile, parseFileDetail, scanStructure } from "../src/parser";
import { syntaxDependencyFiles } from "../src/app/syntax-order";
import { configuredLibraries } from "../src/app/syntax-options";
import { syntaxScope } from "../src/app/syntax-scope";
import { emptySelection, selectDesign, selectedText } from "../src/app/selected-design";
import * as syntaxStubs from "../src/app/syntax-stubs";
import { createStructureScanner } from "../src/app/structure-scanner";

// 执行真实入口函数，仅替换桌面 IO 与周边界面；避免加载整个 Monaco 应用。
function setup() {
  const source = readFileSync("src/main.ts", "utf8");
  const ast = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
  const names = new Set(["runProjectSyntaxCheck", "cancelProjectSyntaxCheck", "cancelRunningSyntaxCheck", "exportSyntaxReport", "reportFileName"]);
  const code = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? "")).map(node => node.getText(ast)).join("\n");
  const panel = new ProblemPanel(document.createElement("section"), { sourceMarkersVisible: true, onSourceMarkersChange() {}, onConfigure() {}, onCancel() {}, onScopeChange() {}, onExport() {}, onOpen() {}, onClose() {} });
  const old: SyntaxCheckResult = { requestId: 1, checkedFiles: 1, cancelled: false, backends: [{ name: "verilator", version: "old", files: 1, status: "completed" }], diagnostics: [] };
  panel.finish(old);
  const context = vm.createContext({
    window, Date, filePathKey, indexedFilePath, configuredLibraries, syntaxScope, selectDesign, selectedText, createStructureScanner, loadSyntaxStubs: async () => syntaxStubs, parseFile, parseFileDetail,
    syntaxScopeScanner: undefined, syntaxBackendStarted: false, activeSelection: emptySelection(), activeTopFiles: new Set(), activeTopology: [], effectiveAnalysisTop: () => undefined,
    state: { folder: "D:/p", ips: [], structures: new Map(), contents: new Map(), definitionPreferences: new Map() },
    projectReady: true, scanIssues: [], syntaxRefreshTimer: undefined, syntaxSerial: 1, runningSyntaxRequest: 0, syntaxChangedWhileRunning: false,
    syntaxOptions: { ...emptySyntaxCheckOptions }, lastSyntaxOptions: { ...emptySyntaxCheckOptions }, lastSyntaxResult: old,
    validateSyntaxOptions: () => [], moduleMetadataLoader: { invalidateIps() {} }, groups: [], analysisScope: "project",
    projectHdlFiles: vi.fn(() => ["D:/p/a.sv"]), analysisHdlFiles: vi.fn(() => ["D:/p/a.sv"]),
    cancelSyntaxCheck: vi.fn(), runSyntaxCheck: vi.fn(), explainVerilatorSyntax() {},
    problemPanel: panel, refreshFactsViews: vi.fn(), statusbar: { hint: vi.fn(), error: vi.fn() },
    choiceDialog: vi.fn(async () => 1), saveReportDialog: vi.fn(async () => "D:/p/report.csv"), writeFile: vi.fn(),
    factsScheduler: { values: () => [], start: vi.fn() }, inAnalysisScope: () => true, syntaxReportCsv, syntaxReportHtml,
  });
  vm.runInContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return { context, panel, old };
}

it.each([false, true])("删除最后一个文件取消在飞检查，迟到结果或失败不能回填（失败=%s）", async failed => {
  const { context, panel, old } = setup();
  let finish!: (value: SyntaxCheckResult) => void;
  let reject!: (reason: Error) => void;
  context.runSyntaxCheck.mockImplementation(() => new Promise((resolve, fail) => { finish = resolve; reject = fail; }));
  const pending = context.runProjectSyntaxCheck();
  await vi.waitFor(() => expect(context.runSyntaxCheck).toHaveBeenCalledOnce());
  const request = context.runningSyntaxRequest;
  context.projectHdlFiles.mockReturnValue([]); context.analysisHdlFiles.mockReturnValue([]);
  await context.runProjectSyntaxCheck();
  expect(context.cancelSyntaxCheck).toHaveBeenCalledWith(request);
  expect(context.runningSyntaxRequest).toBe(0);
  expect(context.lastSyntaxResult.checkedFiles).toBe(0);
  expect(panel.indicator.running).toBe(false);
  if (failed) reject(new Error("old request failed"));
  else finish({ ...old, requestId: request, checkedFiles: 99 });
  await pending;
  expect(context.lastSyntaxResult.checkedFiles).toBe(0);
  expect(panel.indicator).toMatchObject({ running: false, stale: false, failed: false });
});

it("从桌面导出时保留工程载入问题，未知目录不增加已发现 HDL 数量", async () => {
  const { context } = setup();
  context.scanIssues = [{ file: "D:/p/bad.v", reason: "编码损坏", hdl: true }, { file: "D:/p/denied", reason: "拒绝访问" }];
  await context.exportSyntaxReport("csv");
  const csv = context.writeFile.mock.calls[0][1];
  expect(csv).toContain('"全部工程","2","2","0"');
  expect(csv).toContain('"LoadIssue","D:/p/bad.v","编码损坏"');
  expect(csv).toContain('"LoadIssue","D:/p/denied","拒绝访问"');
});

it("取消未保存结构扫描时终止 Worker，旧任务不发布范围或启动后端", async () => {
  const { context, panel } = setup();
  context.state.contents.set("D:/p/a.sv", { content: "module a; endmodule" });
  context.groups = [{ tabs: { allTabs: [{ path: "D:/p/a.sv", dirty: true, encoding: "utf8", model: { getValue: () => "module a; child u(); endmodule" } }] } }];
  let reject!: (error: Error) => void;
  const dispose = vi.fn(() => reject?.(new Error("结构解析已取消")));
  context.createStructureScanner = () => ({ scan: () => new Promise((_, fail) => { reject = fail; }), dispose });
  const pending = context.runProjectSyntaxCheck();
  context.cancelRunningSyntaxCheck();
  expect(await pending).toBe(false);
  expect(dispose).toHaveBeenCalled();
  expect(context.runSyntaxCheck).not.toHaveBeenCalled();
  expect(context.cancelSyntaxCheck).not.toHaveBeenCalled();
  expect(context.lastSyntaxResult.cancelled).toBe(true);
  expect(panel.indicator).toMatchObject({ running: false, failed: false });
});

it("未保存新增例化按快照纳入传递子模块，移除后退出检查范围", async () => {
  const { context, old } = setup();
  const sources = new Map([
    ["D:/p/top.sv", "module top(input d,output q); assign q=d; endmodule"],
    ["D:/p/blocks.sv", "module child(input d,output q); leaf u(.d(d),.q(q)); endmodule"],
    ["D:/p/leaf.sv", "module leaf(input d,output q); assign q=d; endmodule"],
  ]);
  context.state.contents = new Map([...sources].map(([file, content]) => [file, { content }]));
  context.state.structures = new Map([...sources].map(([file, content]) => [file, scanStructure(content, file)]));
  let edited = "module top(input d,output q); child u(.d(d),.q(q)); endmodule";
  context.groups = [{ tabs: { allTabs: [{ dirty: true, path: "D:/p/top.sv", encoding: "utf8", model: { getValue: () => edited } }] } }];
  context.analysisScope = "top";
  context.effectiveAnalysisTop = () => "top";
  context.activeTopFiles = new Set([filePathKey("D:/p/top.sv")]);
  context.fileContent = (file: string) => file === "D:/p/top.sv" ? edited : sources.get(file);
  context.syntaxDependencyFiles = syntaxDependencyFiles;
  context.projectHdlFiles.mockReturnValue([...sources.keys()]);
  context.analysisHdlFiles.mockReturnValue(["D:/p/top.sv"]);
  context.runSyntaxCheck.mockResolvedValue(old);
  await context.runProjectSyntaxCheck();
  expect(new Set(context.runSyntaxCheck.mock.calls[0][1])).toEqual(new Set(sources.keys()));
  edited = sources.get("D:/p/top.sv")!;
  await context.runProjectSyntaxCheck();
  expect(context.runSyntaxCheck.mock.calls[1][1]).toEqual(["D:/p/top.sv"]);
});

it("桌面检查使用未保存的真实 Verilog 定义过滤同名 VHDL 黑盒", async () => {
  const { context, old } = setup();
  const sources = new Map([
    ["D:/p/core.sv", "module before_edit; endmodule"],
    ["D:/p/core.vhd", "entity core is end;"],
    ["D:/p/vchild.vhd", "entity vchild is end;"],
  ]);
  context.state.contents = new Map([...sources].map(([file, content]) => [file, { content }]));
  context.state.structures = new Map([...sources].map(([file, content]) => [file, scanStructure(content, file)]));
  context.groups = [{ tabs: { allTabs: [{ dirty: true, path: "D:/p/core.sv", encoding: "utf8", model: { getValue: () => "module core; endmodule" } }] } }];
  context.projectHdlFiles.mockReturnValue([...sources.keys()]);
  context.runSyntaxCheck.mockResolvedValue(old);
  expect(await context.runProjectSyntaxCheck()).toBe(true);
  expect(context.runSyntaxCheck.mock.calls[0][5].map((stub: { name: string }) => stub.name)).toEqual(["vchild"]);
});

it("桌面检查为 Verilog 和 VHDL 厂商原语生成接口黑盒", async () => {
  const { context, old } = setup();
  const sources = new Map([
    ["D:/p/a.sv", "module top(input d, output q); BUFG u_buf(.I(d), .O(q)); endmodule"],
    ["D:/p/b.vhd", "library unisim; use unisim.vcomponents.all; entity vtop is end; architecture rtl of vtop is begin u_buf:entity unisim.BUFG port map(I=>'0',O=>open); end;"],
  ]);
  context.state.contents = new Map([...sources].map(([file, content]) => [file, { content }]));
  context.state.structures = new Map([...sources].map(([file, content]) => [file, scanStructure(content, file)]));
  context.projectHdlFiles.mockReturnValue([...sources.keys()]);
  context.runSyntaxCheck.mockResolvedValue(old);
  expect(await context.runProjectSyntaxCheck()).toBe(true);
  const stubs = context.runSyntaxCheck.mock.calls[0][5];
  expect(stubs.map((stub: { name: string }) => stub.name)).toContain("BUFG");
  expect(stubs.find((stub: { name: string }) => stub.name === "BUFG").source).toContain("(output O, input I)");
  const vhdlStubs = context.runSyntaxCheck.mock.calls[0][8];
  expect(vhdlStubs.map((stub: { name: string; library: string }) => [stub.library, stub.name])).toEqual([["unisim", "BUFG"], ["unisim", "VComponents"]]);
  expect(vhdlStubs[0].source).toContain("I : in std_ulogic");
  expect(vhdlStubs[0].source).toContain("O : out std_ulogic");
});

it("调用失败后导出旧结果仍记录过期和失败，成功重试后清除失败", async () => {
  const { context, panel, old } = setup();
  panel.markStale();
  context.runSyntaxCheck.mockRejectedValueOnce(new Error("backend <unavailable>"));
  expect(await context.runProjectSyntaxCheck()).toBe(false);
  await context.exportSyntaxReport("csv");
  expect(context.choiceDialog).toHaveBeenCalledOnce();
  expect(context.writeFile.mock.calls[0][1]).toContain('"Stale","true"');
  expect(context.writeFile.mock.calls[0][1]).toContain('"Failure","Error: backend <unavailable>"');
  await context.exportSyntaxReport("html");
  expect(context.writeFile.mock.calls[1][1]).toContain("backend &lt;unavailable&gt;");
  context.runSyntaxCheck.mockResolvedValueOnce({ ...old, requestId: 3 });
  expect(await context.runProjectSyntaxCheck()).toBe(true);
  expect(panel.indicator).toMatchObject({ stale: false, failed: false });
});

it("保存对话框期间重新分析时，导出固定的完整结果快照", async () => {
  const { context, panel } = setup();
  panel.setBuiltins([{ file: "D:/p/a.sv", line: 1, column: 1, severity: "warning", ruleId: "OLD", source: "builtin", category: "synth", message: "完整结果" }]);
  context.saveReportDialog.mockImplementation(async () => {
    panel.setBuiltins([{ file: "D:/p/a.sv", line: 1, column: 1, severity: "warning", ruleId: "PARTIAL", source: "builtin", category: "synth", message: "部分结果" }], true, true);
    return "D:/p/report.csv";
  });
  await context.exportSyntaxReport("csv");
  const output = context.writeFile.mock.calls[0][1];
  expect(output).toContain("完整结果");
  expect(output).not.toContain("部分结果");
});

it("桌面全部工程改选 XCI 后，两个后端只收到选中目录的一个黑盒", async () => {
  const {context,old}=setup();
  const ips=["a","b"].map(dir=>({name:"core",file:"D:/p/"+dir+"/core.xci"}));
  context.state.ips=ips;
  context.state.definitionPreferences.set("core",ips[1].file);
  context.moduleMetadataLoader.loadIpPorts=vi.fn(async (ip:{file:string})=>({ports:[{name:ip.file===ips[1].file?"chosen":"rejected",direction:"input"}],parameters:[]}));
  context.runSyntaxCheck.mockResolvedValue(old);
  expect(await context.runProjectSyntaxCheck()).toBe(true);
  expect(context.moduleMetadataLoader.loadIpPorts).toHaveBeenCalledExactlyOnceWith(ips[1]);
  for(const parameter of [5,8]) {
    const stubs=context.runSyntaxCheck.mock.calls[0][parameter];
    expect(stubs).toHaveLength(1);
    expect(stubs[0].source).toContain("chosen");
  }
});
