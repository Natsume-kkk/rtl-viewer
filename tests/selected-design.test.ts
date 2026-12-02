import { expect, it } from "vitest";
import { parseFileDetail, scanStructure } from "../src/parser";
import { ModuleIndex, type DefinitionPreference } from "../src/model";
import { selectDesign, selectedText } from "../src/app/selected-design";
import { runProjectRules } from "../src/analysis/project-rules";
import { SignalProject } from "../src/analysis/signal-flow";
import { analyzeSignalTrace } from "../src/analysis/signal-trace";
import { syntaxDependencyFiles } from "../src/app/syntax-order";
import { syntaxScope } from "../src/app/syntax-scope";
import { analyzeDefinitionChoices } from "../src/app/definition-choices";
import { checkFile } from "../src/analysis/check-file";
import { verilogEntityStubs, verilogStub } from "../src/app/syntax-stubs";
import type { SyntaxDiagnostic } from "../src/ipc";
import { createFactsScheduler } from "../src/app/facts-scheduler";

function design(files: Record<string, string>, preferences = new Map<string, DefinitionPreference>(), libraries = new Map<string, string>()) {
  return syntaxScope(new Map(Object.entries(files).map(([file, content]) => [file, scanStructure(content, file)])), [], preferences, "top", libraries);
}

it("Windows 绝对路径的同名候选推荐唯一匹配版本", () => {
  const files: Record<string, string> = {
    "D:/RTL/top.v": "module top; child u(.data(1'b0)); endmodule",
    "D:/RTL/a/core.v": "module child(input clk); endmodule",
    "D:/RTL/b/core.v": "module child(input data); endmodule",
  };
  const choices = analyzeDefinitionChoices(design(files).topology[0].children[0], file => files[file]);
  expect(choices.map(choice => !!choice.recommended)).toEqual([false, true]);
});

it("独立的唯一 entity 和 architecture 自动组合，无需手选", () => {
  const scope = design({ "decl.vhd": "entity top is end;", "impl.vhd": "architecture rtl of top is begin end;" });
  expect(scope.topology[0].definitionCandidates).toBeUndefined();
  expect(scope.files).toEqual(new Set(["decl.vhd", "impl.vhd"]));
});

it("同文件双实现按 architecture 提供两个候选；显式例化使用指定实现", () => {
  const core = "entity core is end;\narchitecture first of core is begin a:entity work.aa; end;\narchitecture second of core is begin b:entity work.bb; end;";
  const top = "entity top is end; architecture rtl of top is begin a:entity work.core; b:entity work.core(second); end;";
  const [free, explicit] = design({ "core.vhd": core, "top.vhd": top }).topology[0].children;
  expect(free.definitionCandidates?.map(item => item.line)).toEqual([2, 3]);
  expect(explicit.problem).toBeUndefined();
  expect(explicit.children.map(node => node.moduleName)).toEqual(["bb"]);
});

it("普通 VHDL 直接例化按逻辑库和当前文件的 work 绑定", () => {
  const files = {
    "top.vhd": "entity top is end; architecture rtl of top is begin a:entity work.CORE; b:entity lib_b.core; end;",
    "a.vhd": "entity core is end; architecture rtl of core is begin end;",
    "b.vhd": "entity core is end; architecture rtl of core is begin end;",
  };
  const scope = design(files, new Map(), new Map([["top.vhd","lib_a"],["a.vhd","lib_a"],["b.vhd","lib_b"]]));
  expect(scope.topology[0].children.map(node => node.file)).toEqual(["a.vhd","b.vhd"]);
});

it("保存造成可达范围增加时单文件刷新补齐新文件", async () => {
  let paths = ["top.sv"];
  const progress: number[][] = [];
  const scheduler = createFactsScheduler({ files: () => paths.map(file => ({file, content:"module m; endmodule"})), priorityFile: () => undefined, result() {}, progress: (done,total) => progress.push([done,total]), complete() {} },
    async (file, content) => ({ fingerprint: content, ...checkFile(file, content) }));
  await scheduler.start();
  paths = ["top.sv","child.sv"];
  await scheduler.start(new Set(["top.sv"]));
  expect(scheduler.values().map(item => item.file).sort()).toEqual(["child.sv","top.sv"]);
  expect(progress.at(-1)).toEqual([2,2]);
});

it("切片左值参与赋值位宽检查，保留相同位宽的对照", () => {
  const widthRules = (width: number) => checkFile("top.sv", "module top(input [" + (width-1) + ":0] d, output [7:0] q); assign q[3:0] = d; endmodule").diagnostics.filter(d => d.ruleId === "10157-R-10-2");
  expect(widthRules(8)).toHaveLength(1);
  expect(widthRules(4)).toHaveLength(0);
});

it("VHDL bit_vector 黑盒保留两个方向的索引", () => {
  for (const [range, converted] of [["7 downto 0", "[7:0]"], ["0 to 7", "[0:7]"]]) {
    expect(verilogStub("bridge", [{name:"data",direction:"in",width:"bit_vector(" + range + ")"}], [], true)).toContain(converted + " data");
  }
});

it.each([false, true])("检查保留备选文件中的 helper，切换后仍检出选中接口的位宽问题（全部=%s）", all => {
  const files: Record<string,string> = {
    "top.sv": "module top(input [7:0] d); core child(.i(d)); helper kept(); endmodule",
    "a.sv": "module core(input [7:0] i); endmodule",
    "b.sv": "module core(input i); endmodule\nmodule helper; endmodule",
    "other.sv": "module other; endmodule",
  };
  for (const choice of ["a.sv", "b.sv"]) {
    const scope = design(files, new Map([["core",choice]]));
    const selection = selectDesign(scope.index, scope.variants, all, file => files[file]);
    const providers = Object.keys(files).filter(file => !selection.excluded.has(file) && (all || scope.files.has(file)));
    const inputs = providers.map(file => checkFile(file, selectedText(files[file], selection.ranges.get(file), true)).facts);
    expect(inputs.flatMap(input => input.definitions.map(def => def.name)).sort()).toEqual((all ? ["core","helper","other","top"] : ["core","helper","top"]).sort());
    expect(runProjectRules(inputs).some(d => d.ruleId === "10157-R-10-1")).toBe(choice === "b.sv");
    if (choice === "a.sv") {
      const projected = selectedText(files["b.sv"], selection.ranges.get("b.sv"));
      expect(projected.indexOf("module helper")).toBe(files["b.sv"].indexOf("module helper"));
    }
  }
});

it("VHDL 依赖补入未选文件里的 package 后，GHDL 输入只含一份 entity", () => {
  const files: Record<string,string> = {
    "top.vhd": "use work.defs.all; entity top is end; architecture rtl of top is begin u:entity work.core; end;",
    "a.vhd": "library ieee; use ieee.std_logic_1164.all; entity core is end; architecture rtl of core is begin end;\npackage defs is constant w:integer:=8; end;",
    "b.vhd": "entity core is end; architecture rtl of core is begin end;",
  };
  const scope = design(files, new Map([["core","b.vhd"]]));
  const selection = selectDesign(scope.index, scope.variants, false, file => files[file]);
  const projected = (file: string) => selectedText(files[file], selection.ranges.get(file));
  const deps = syntaxDependencyFiles(Object.keys(files).map(actual => ({actual,library:"work"})), scope.files, source => projected(source.actual));
  expect(deps.sort()).toEqual(["a.vhd","b.vhd","top.vhd"]);
  expect(projected("a.vhd").trim()).toBe("package defs is constant w:integer:=8; end;");
});

it("无法安全遮蔽编译指令时记录受限文件，保留独立文件的检查", () => {
  const files: Record<string,string> = { "a.sv":"module core; endmodule", "b.sv":"module core;\n\x60define SHARED 1\nendmodule\nmodule helper; endmodule", "top.sv":"module top; core u(); helper h(); endmodule" };
  const scope = design(files, new Map([["core","a.sv"]]));
  const selected = selectDesign(scope.index, scope.variants, false, file => files[file]);
  expect([...selected.excluded]).toEqual(["b.sv"]);
  expect(selected.limitations).toMatchObject([{file:"b.sv",message:expect.stringContaining("分析受限")}]);
});

it("历史大小写别名互相矛盾时保持冲突，重新选择后按规范键恢复", () => {
  const files = {"one.v":"module CORE; endmodule", "two.v":"module CORE; endmodule", "low.v":"module core; endmodule"};
  const {index} = design(files, new Map([["core","one.v"],["CORE","two.v"]]));
  expect(index.resolve("CORE")).toBeUndefined();
  expect(index.resolve("core")?.file).toBe("low.v");
  expect(index.setPreferred("CORE","TWO.V")).toBe(true);
  expect(design(files, index.savedPreferences()).index.resolve("CORE")?.file).toBe("two.v");
});

it("显式 architecture 与手选实现并存，信号 Worker 只追踪对应驱动", async () => {
  const files = new Map([
    ["top.vhd","entity top is port (a:in bit; q,r:out bit); end; architecture rtl of top is begin x:entity work.core port map(a,q); y:entity work.core(second) port map(a,r); end;"],
    ["core.vhd","entity core is port(i:in bit; o:out bit); end;\narchitecture first of core is begin o <= i; end;\narchitecture second of core is begin o <= '1'; end;"],
  ]);
  const structures = new Map([...files].map(([file, source]) => [file, scanStructure(source,file)]));
  const index = new ModuleIndex();
  for (const modules of structures.values()) index.addStructure(modules);
  index.setPreferred("core","core.vhd","first");
  const project = new SignalProject(files, structures, undefined, index.settings());
  const root = project.root("top")!;
  const [x, y] = project.moduleForContext(root)!.instances.map(inst => project.child(root,inst));
  expect(project.moduleForContext(x)?.assignments.map(a => a.expression)).toEqual(["i"]);
  expect(project.moduleForContext(y)?.assignments.map(a => a.expression)).toEqual(["'1'"]);
  const {up} = await analyzeSignalTrace({sources:[...files], structures:[...structures], bindings:index.settings(),
    context:y,signal:"o",scope:-1, mode:"port",source:{file:"core.vhd",line:3,column:38}});
  expect(JSON.stringify(up)).toContain("'1'");
  expect(JSON.stringify(up)).not.toContain("多个 architecture");
});

it("跨文件端口规则按调用方 work 和显式库查找接口", () => {
  const files = {
    "top.vhd": "entity top is end; architecture rtl of top is begin a:entity work.core; b:entity lib_b.core; end;",
    "a.vhd": "entity core is port(required_a:in bit); end;",
    "b.vhd": "entity core is port(optional_b:in bit:='0'); end;",
  };
  const libraries = new Map([["top.vhd","lib_a"],["a.vhd","lib_a"],["b.vhd","lib_b"]]);
  const facts = Object.entries(files).map(([file, content]) => checkFile(file, content).facts);
  expect(runProjectRules(facts, libraries).filter(item => item.ruleId === "9765-4.1-b").map(item=>item.message)).toEqual([expect.stringContaining("required_a")]);
});

it("不为无法识别的 VHDL 端口生成标量黑盒，给出端口与受限位置", () => {
  const limitations: SyntaxDiagnostic[] = [];
  const modules = parseFileDetail("entity core is port(data:in packet_t); end;", "core.vhd");
  expect(verilogEntityStubs(modules, new Set(), limitations, new Set(["core"]))).toEqual([]);
  expect(limitations).toMatchObject([{file:"core.vhd", ruleId:"ANALYSIS-BOUNDARY", message:expect.stringContaining("core.data")}]);
});

it("自动顶层按显式 architecture 的实际可达范围排序", () => {
  const files = {
    "other.sv": "module other; mid u(); endmodule module mid; plain u(); endmodule module plain; endmodule",
    "top.vhd": "entity top is end; architecture rtl of top is begin u:entity work.core(deep); end;",
    "core.vhd": "entity core is end; architecture shallow of core is begin end; architecture deep of core is begin u:entity work.level_one; end;",
    "level_one.vhd": "entity level_one is end; architecture rtl of level_one is begin u:entity work.level_two; end;",
    "level_two.vhd": "entity level_two is end;",
  };
  const structures = new Map(Object.entries(files).map(([file, content]) => [file,scanStructure(content,file)]));
  expect(syntaxScope(structures,[],new Map()).topology[0].moduleName).toBe("top");
});

it("捕获快照失败后，下次单文件刷新会重新覆盖全部纳入范围的文件", async () => {
  let fail = false;
  let files = ["top.sv"];
  const scheduler = createFactsScheduler({
    async files() {
      if (fail) throw Error("快照读取失败");
      return files.map(file => ({file,content:"module m; endmodule"}));
    },
    priorityFile:() => undefined, result() {}, progress() {}, complete() {},
  }, async (file, content) => ({fingerprint:content,...checkFile(file,content)}));
  await scheduler.start();
  files = ["top.sv","child.sv"];
  fail = true;
  await scheduler.start(new Set(["top.sv"]));
  expect(scheduler.diagnosticValues()).toContainEqual(expect.objectContaining({ruleId:"ANALYSIS-FAILED"}));
  fail = false;
  await scheduler.start(new Set(["top.sv"]));
  expect(scheduler.values().map(item => item.file).sort()).toEqual(["child.sv","top.sv"]);
  expect(scheduler.diagnosticValues().some(d => d.ruleId === "ANALYSIS-FAILED")).toBe(false);
});
