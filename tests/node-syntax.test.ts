import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runNodeSyntaxCheck } from "../src/app/node-syntax";
import { emptySyntaxCheckOptions, type SyntaxDiagnostic } from "../src/ipc";
import { syntaxScope } from "../src/app/syntax-scope";
import { selectDesign, selectedText } from "../src/app/selected-design";
import { scanStructure } from "../src/parser";
import { filePathKey } from "../src/file-path";
import { diagnosticDisplayMessage } from "../src/app/diagnostic-display";
import { syntaxDependencyFiles } from "../src/app/syntax-order";
import { verilogStub } from "../src/app/syntax-stubs";
import { buildStubs } from "../scripts/rtl-lint";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function syntaxFixture(sources: Record<string, string | Buffer>) {
  fs.mkdirSync(path.resolve(".tmp"), { recursive: true });
  const root = fs.mkdtempSync(path.resolve(".tmp/syntax-regression-"));
  roots.push(root);
  const files = Object.entries(sources).map(([name, source]) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return file;
  });
  return { requestId: 11, root, files, stubs: [], options: emptySyntaxCheckOptions };
}

it("纯警告超过上限后仍保留 5000 条真实诊断，不增加错误", () => {
  const body = Array.from({ length: 5010 }, (_, i) => `wire tap_${i};`).join("\n");
  const request = syntaxFixture({ "top.v": `module top;\n${body}\nendmodule\n` });
  const result = runNodeSyntaxCheck(request);
  expect(result.diagnostics).toHaveLength(5000);
  expect(result.diagnostics.every(item => item.severity === "warning")).toBe(true);
  expect(result.omittedDiagnostics).toBe(10);
});

it("VHDL 黑盒顶层不能屏蔽实际 Verilog 子模块的语义诊断", () => {
  const request = syntaxFixture({
    "top.vhd": "entity top is port(d:in bit; q:out bit); end; architecture rtl of top is component child port(d:in bit; q:out bit); end component; begin u:child port map(d,q); end;\n",
    "child.sv": "module child(input wire [7:0] d, output wire q); assign q=d; endmodule\n",
  });
  const result = runNodeSyntaxCheck({ ...request, top: "top", stubs: [{ name: "top", source: "module top(input d,output q); endmodule\n" }] });
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ ruleId: "VERILATOR-WIDTHTRUNC", file: request.files[1].replaceAll("\\", "/") }));
});

it("黑盒保持参数默认值，不制造端口位宽差异", () => {
  const request = syntaxFixture({ "top.sv": "module top(input [7:0] data); child u(.data(data)); endmodule\n" });
  const source = verilogStub("child", [{ name: "data", direction: "in", width: "std_logic_vector(width-1 downto 0)" }], [{ name: "WIDTH", defaultValue: "8" }], true);
  const result = runNodeSyntaxCheck({ ...request, top: "top", stubs: [{ name: "child", source }] });
  expect(result.diagnostics.filter(item => item.severity === "error" || item.ruleId.startsWith("VERILATOR-WIDTH"))).toEqual([]);
});

it("未知黑盒默认值要求显式参数覆盖，不生成确定的假位宽", () => {
  const request = syntaxFixture({ "top.sv": "module top(input [7:0] data); child #(.WIDTH(8)) u(.data(data)); endmodule\n" });
  const source = verilogStub("child", [{ name: "data", direction: "input", width: "[WIDTH-1:0]" }], [{ name: "WIDTH", defaultValue: "vendor_width()" }]);
  const result = runNodeSyntaxCheck({ ...request, top: "top", stubs: [{ name: "child", source }] });
  expect(result.diagnostics.filter(item => item.severity === "error" || item.ruleId.startsWith("VERILATOR-WIDTH"))).toEqual([]);
  fs.writeFileSync(request.files[0], "module top(input [7:0] data); child u(.data(data)); endmodule\n");
  expect(runNodeSyntaxCheck({ ...request, top: "top", stubs: [{ name: "child", source }] }).diagnostics).toContainEqual(expect.objectContaining({ severity: "error", message: expect.stringMatching(/parameter|default/i) }));
});

it("厂商原语使用例化接口黑盒且不影响未知模块诊断", () => {
  const request = syntaxFixture({
    "top.sv": "module top(input wire d, output wire q); BUFG u_buf(.I(d), .O(q)); missing u_missing(); endmodule\n",
  });
  const stubs = buildStubs(request.files);
  expect(stubs.stubs.map(stub => stub.name)).toEqual(["BUFG"]);
  const result = runNodeSyntaxCheck({ ...request, top: "top", ...stubs });
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([
    expect.objectContaining({ ruleId: "VERILATOR-MODMISSING", message: expect.stringContaining("missing") }),
  ]);
});

it("VHDL 直接例化的厂商原语使用接口黑盒", () => {
  const request = syntaxFixture({
    "top.vhd": "library ieee; use ieee.std_logic_1164.all; entity top is port(a:in std_logic; q:out std_logic); end; architecture rtl of top is begin u_buf:entity work.BUFG port map(I=>a,O=>q); end;\n",
  });
  const stubs = buildStubs(request.files);
  expect(stubs.vhdlStubs.map(stub => stub.name)).toEqual(["BUFG"]);
  const result = runNodeSyntaxCheck({ ...request, top: "top", ...stubs });
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("Verilator 使用 LUT6_2 的真实接口，并报告拼错的引脚和模块", () => {
  const source = "module top(input [5:0] d, output q); LUT6_2 #(.INIT(64'h8)) u(.O5(),.O6(q),.I0(d[0]),.I1(d[1]),.I2(d[2]),.I3(d[3]),.I4(d[4]),.I5(d[5])); endmodule";
  const request = syntaxFixture({ "top.sv": source });
  const check = (text: string) => {
    fs.writeFileSync(request.files[0], text);
    return runNodeSyntaxCheck({ ...request, top: "top", ...buildStubs(request.files) }).diagnostics.filter(item => item.severity === "error");
  };
  expect(check(source)).toEqual([]);
  expect(check(source.replace(".I5(", ".IX("))).toContainEqual(expect.objectContaining({ ruleId: "VERILATOR-PINNOTFOUND", message: expect.stringContaining("IX") }));
  expect(check(source.replace("LUT6_2", "LUT6_20"))).toContainEqual(expect.objectContaining({ ruleId: "VERILATOR-MODMISSING" }));
  expect(check("module top; LUT6_2 u(.own(1'b1)); endmodule module LUT6_2(input own); endmodule")).toEqual([]);
});

it("Verilator 保留工程里的未用信号告警，空原语接口不产生实现告警", () => {
  const request = syntaxFixture({
    "top.sv": "module top(input d, output q); wire spare_value; LUT6_2 u(.I0(d),.I1(d),.I2(d),.I3(d),.I4(d),.I5(d),.O5(),.O6(q)); endmodule",
  });
  const result = runNodeSyntaxCheck({ ...request, ...buildStubs(request.files) });
  const unused = result.diagnostics.filter(item => ["VERILATOR-UNUSEDPARAM", "VERILATOR-UNDRIVEN", "VERILATOR-UNUSEDSIGNAL"].includes(item.ruleId));
  expect(unused).toContainEqual(expect.objectContaining({ message: expect.stringContaining("spare_value") }));
  expect(unused.every(item => path.resolve(item.file) === request.files[0])).toBe(true);
});

it("GHDL 按库检查 UNISIM 直接例化、VComponents 和同名 work 实体", () => {
  const source = `library ieee; use ieee.std_logic_1164.all;
library Unisim; use Unisim.VComponents.all;
entity top is port(a : in std_logic; q, r : out std_logic); end;
architecture rtl of top is begin
  u: entity UNISIM.BuFg port map(I => a, O => q);
  v: lut6_2 generic map(INIT => X"0123456789ABCDEF") port map(open, r, a, a, a, a, a, a);
  w: entity work.BUFG port map(own_port => a);
end;`;
  const request = syntaxFixture({ "top.vhd": source, "local.vhd": "library ieee; use ieee.std_logic_1164.all; entity BUFG is port(own_port : in std_logic); end;" });
  const check = (text: string) => {
    fs.writeFileSync(request.files[0], text);
    return runNodeSyntaxCheck({ ...request, ...buildStubs(request.files) });
  };
  const good = check(source);
  expect(good.diagnostics).toEqual([]);
  expect(good.checkedFiles).toBe(2);
  expect(check(source.replace("I => a", "BAD_PIN => a")).diagnostics).toContainEqual(expect.objectContaining({ severity: "error", message: expect.stringMatching(/bad_pin/i) }));
  expect(check(source.replace("v: lut6_2", "v: lut6_20")).diagnostics).toContainEqual(expect.objectContaining({ severity: "error", message: expect.stringMatching(/lut6_20/i) }));
});

it("GHDL 使用映射到 unisim 的工程实体和 VComponents 包", () => {
  const request = syntaxFixture({
    "top.vhd": "library unisim; use unisim.vcomponents.all; entity top is end; architecture rtl of top is begin d: entity unisim.BUFG port map(own => '1'); c: BUFG port map(own => '0'); end;",
    "vendor.vhd": "entity BUFG is port(own: in bit); end; package VComponents is component BUFG port(own: in bit); end component; end;",
  });
  const vhdlLibraries = [{ file: request.files[1], library: "unisim" }];
  const stubs = buildStubs(request.files, undefined, vhdlLibraries);
  expect(stubs.vhdlStubs).toEqual([]);
  expect(runNodeSyntaxCheck({ ...request, ...stubs, options: { ...request.options, vhdlLibraries } }).diagnostics).toEqual([]);
});

it("GHDL 优先使用 -P 指定的预编译 UNISIM 库", () => {
  const request = syntaxFixture({
    "top.vhd": "library unisim; use unisim.vcomponents.all; entity top is end; architecture rtl of top is begin u: entity unisim.BUFG port map(own => '0'); end;",
    "vendor.vhd": "entity BUFG is port(own : in bit); end; package VComponents is end;",
  });
  const directory = path.join(request.root, "compiled");
  fs.mkdirSync(directory);
  const ghdl = path.resolve(process.env.RTL_VIEWER_TOOLS ?? "tools/windows-x64", "ghdl/bin/ghdl.exe");
  const compiled = spawnSync(ghdl, ["-a", "--std=08", "--work=unisim", `--workdir=${directory}`, request.files[1]], { encoding: "utf8" });
  expect(compiled.status, compiled.stderr).toBe(0);
  const files = [request.files[0]];
  const result = runNodeSyntaxCheck({ ...request, files, ...buildStubs(files), options: { ...request.options, ghdlArgs: [`-P${directory}`] } });
  expect(result.diagnostics).toEqual([]);
  expect(result.checkedFiles).toBe(1);
});

it("补充识别的原语变体不引入缺模块或端口方向错误", () => {
  const request = syntaxFixture({
    "top.sv": "module top(input wire a, input wire ce, output wire q); BUFGCE_DIV u_buf(.I(a), .CE(ce), .CLR(1'b0), .O(q)); endmodule\n",
  });
  const stubs = buildStubs(request.files);
  expect(stubs.stubs.map(stub => stub.name)).toEqual(["BUFGCE_DIV"]);
  const result = runNodeSyntaxCheck({ ...request, top: "top", ...stubs });
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("CLI 分文件 entity 和 architecture 只生成一个完整接口", () => {
  const request = syntaxFixture({
    "top.sv": "module top(input a,output y); child u(.a(a),.y(y)); endmodule\n",
    "a_entity.vhd": "entity child is port(a:in bit; y:out bit); end;\n",
    "z_arch.vhd": "architecture rtl of child is begin y<=a; end;\n",
  });
  const stubs = buildStubs(request.files);
  expect(stubs.stubs).toHaveLength(1);
  expect(runNodeSyntaxCheck({ ...request, top: "top", ...stubs }).diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("CLI 重复 entity 不猜选黑盒接口", () => {
  const request = syntaxFixture({
    "one.vhd": "entity child is port(a:in bit); end;\n",
    "two.vhd": "entity CHILD is port(b:in bit); end;\n",
  });
  expect(buildStubs(request.files).stubs).toEqual([]);
});

it("混合工程保留真实 Verilog 定义，且按大小写保护不同名的 VHDL 黑盒", () => {
  const request = syntaxFixture({
    "top.sv": "module top(input a,output y); core u(.a(a),.y(y)); endmodule\n",
    "core.sv": "module core(input a,output y); assign y=a; endmodule\n",
    "core.vhd": "entity core is port(wide:in bit); end;\n",
    "another.vhd": "entity OTHER is end;\n",
    "other.sv": "module other; endmodule\n",
  });
  const stubs = buildStubs(request.files);
  expect(stubs.stubs.map(stub => stub.name)).toEqual(["OTHER"]);
  const result = runNodeSyntaxCheck({ ...request, top: "top", ...stubs });
  expect(result.diagnostics.filter(item => item.severity === "error" || item.ruleId === "VERILATOR-MODDUP")).toEqual([]);
});

it("真实 GHDL 先分析 VHDL context，再检查引用方", () => {
  const request = syntaxFixture({
    "a_top.vhd": "context work.common_ctx; entity top is port (a : in std_logic); end;\n",
    "z_context.vhd": "context common_ctx is library ieee; use ieee.std_logic_1164.all; end context;\n",
  });
  const result = runNodeSyntaxCheck(request);
  expect(result.checkedFiles).toBe(2);
  expect(result.diagnostics).toEqual([]);
});

it.each(["automatic", "static"])("package %s 的依赖被选入并先于使用者检查", lifetime => {
  const request = syntaxFixture({
    "a_top.sv": "module top(output pkg::word_t y); assign y=0; endmodule\n",
    "z_pkg.sv": `package ${lifetime} pkg; typedef logic [7:0] word_t; endpackage\n`,
  });
  const files = syntaxDependencyFiles(request.files.map(actual => ({ actual, library: "work" })), new Set([request.files[0]]), file => fs.readFileSync(file.actual, "utf8"));
  expect(files).toEqual(request.files);
  expect(runNodeSyntaxCheck({ ...request, files, top: "top" }).diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("GHDL 拒绝无位置的无效参数时返回后端失败", () => {
  const request = syntaxFixture({ "top.vhd": "entity top is end;\n" });
  const options = { ...request.options, ghdlArgs: ["--definitely-not-a-ghdl-option"] };
  const result = runNodeSyntaxCheck({ ...request, options });
  expect(result.checkedFiles).toBe(0);
  expect(result.backends[0].status).toBe("failed");
  expect(result.diagnostics).toEqual([expect.objectContaining({ severity: "error", source: "system", message: expect.stringContaining("unknown command option") })]);
});

it("Verilator 的工程级参数错误保留原文并将后端记为失败", () => {
  const request = syntaxFixture({ "top.sv": "module top; endmodule\n" });
  const options = { ...request.options, verilatorArgs: ["--definitely-not-a-verilator-option"] };
  const result = runNodeSyntaxCheck({ ...request, options });
  expect(result.checkedFiles).toBe(0);
  expect(result.backends[0].status).toBe("failed");
  expect(result.diagnostics).toEqual([expect.objectContaining({ severity: "error", source: "verilator", file: "", message: expect.stringMatching(/Invalid option/i) })]);
});

it("VHDL 顶层补齐包的传递依赖，并把 WORK 解释为当前逻辑库", () => {
  const request = syntaxFixture({
    "a_top.vhd": "use work.dep.all; entity top is port(y : out bit); end; architecture rtl of top is begin y <= VALUE; end;\n",
    "y_dep.vhd": "use work.base.all; package dep is constant VALUE : bit := BASE_VALUE; end package;\n",
    "z_base.vhd": "package base is constant BASE_VALUE : bit := '1'; end package;\n",
    "unrelated.vhd": "entity unrelated is end;\n",
  });
  const [top, dep, base] = request.files;
  const sources = request.files.map(actual => ({ actual, library: "RTL" }));
  const files = syntaxDependencyFiles(sources, new Set([top]), file => fs.readFileSync(file.actual, "utf8"));
  expect(files).toEqual([top, dep, base]);
  const options = { ...request.options, vhdlLibraries: files.map(file => ({ file, library: "RTL" })) };
  const result = runNodeSyntaxCheck({ ...request, files, options });
  expect(result.checkedFiles).toBe(3);
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("无顶层参数时 Verilator 检查独立根模块的位宽", () => {
  const request = syntaxFixture({
    "selected.sv": "module selected(input wire d, output wire q); assign q=d; endmodule\n",
    "unselected.sv": "module unselected(input wire [7:0] d, output wire q); assign q=d; endmodule\n",
  });
  expect(runNodeSyntaxCheck({ ...request, top: "selected" }).diagnostics.some(item => item.ruleId === "VERILATOR-WIDTHTRUNC")).toBe(false);
  const diagnostics = runNodeSyntaxCheck(request).diagnostics;
  expect(diagnostics.some(item => item.ruleId === "VERILATOR-WIDTHTRUNC")).toBe(true);
  expect(diagnostics.some(item => item.ruleId === "VERILATOR-MULTITOP")).toBe(false);
});

it("未保存 include 覆盖磁盘文件，并把诊断映射回原路径", () => {
  const request = syntaxFixture({
    "rtl/top.sv": '`include "../inc/defs.svh"\nmodule top; endmodule\n',
    "inc/defs.svh": "`define WIDTH 8\n",
  });
  const [source, header] = request.files;
  const result = runNodeSyntaxCheck({
    ...request, files: [source],
    snapshots: [{ file: header, content: "invalid_header_syntax !\n", encoding: "utf16le" }],
  });
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: "error", file: header.replaceAll("\\", "/") }));
  expect(fs.readFileSync(header, "utf8")).toBe("`define WIDTH 8\n");
  expect(runNodeSyntaxCheck(request).diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("外部工具读取 UTF-16 磁盘文件及快照时统一使用 UTF-8", () => {
  const verilog = "module top; endmodule\n";
  const vhdl = "entity vtop is end; architecture rtl of vtop is begin end;\n";
  const utf16 = (source: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(source, "utf16le")]);
  const request = syntaxFixture({ "top.sv": utf16(verilog), "vtop.vhd": utf16(vhdl) });
  const [source, entity] = request.files;
  const snapshots = [
    { file: source, content: verilog, encoding: "utf16le" },
    { file: entity, content: vhdl, encoding: "utf16le" },
  ];
  for (const result of [runNodeSyntaxCheck(request), runNodeSyntaxCheck({ ...request, snapshots })]) {
    expect(result.checkedFiles).toBe(2);
    expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
  }
});

it("真实 Verilator 的缺少实例名诊断结合未保存快照解释，补上实例名后通过", () => {
  fs.mkdirSync(path.resolve(".tmp"), { recursive: true });
  const root = fs.mkdtempSync(path.resolve(".tmp/missing-instance-"));
  roots.push(root);
  const file = path.join(root, "top.sv");
  const valid = "module top(input [7:0] signal); child #(.WIDTH(8)) u_child (.data(signal)); endmodule\n";
  fs.writeFileSync(file, valid);
  const request = {
    requestId: 9, root, files: [file], options: emptySyntaxCheckOptions,
    stubs: [{ name: "child", source: "module child #(parameter WIDTH = 8)(input [WIDTH-1:0] data); endmodule\n" }],
  };
  const result = runNodeSyntaxCheck({ ...request, snapshots: [{ file, content: valid.replace("u_child ", ""), encoding: "utf8" }] });
  const error = result.diagnostics.find(diagnostic => diagnostic.syntaxKind === "missing-instance-name");
  expect(error).toMatchObject({ file: file.replaceAll("\\", "/"), severity: "error", ruleId: "VERILATOR-GENERAL", message: "syntax error, unexpected '('" });
  expect(diagnosticDisplayMessage(error!)).toContain("模块例化缺少实例名");
  expect(fs.readFileSync(file, "utf8")).toBe(valid);
  const fixed = runNodeSyntaxCheck(request);
  expect(fixed.diagnostics.filter(diagnostic => diagnostic.severity === "error")).toEqual([]);
  expect(fixed.diagnostics.some(diagnostic => diagnostic.syntaxKind)).toBe(false);
});

it.each([
  { name: "参数名错误", extension: "sv", source: "module top(input [7:0] signal); child #(.BAD_WIDTH(8)) u_child (.data(signal)); endmodule\n", fixed: "module top(input [7:0] signal); child #(.WIDTH(8)) u_child (.data(signal)); endmodule\n", raw: /^Parameter not found:/, expected: "参数未找到：'BAD_WIDTH'" },
  { name: "端口名错误", extension: "sv", source: "module top(input [7:0] signal); child u_child (.bad_data(signal)); endmodule\n", fixed: "module top(input [7:0] signal); child u_child (.data(signal)); endmodule\n", raw: /^Pin not found:/, expected: "端口未找到：'bad_data'" },
  { name: "无参数缺实例名", extension: "sv", source: "module top(input [7:0] signal); child (.data(signal)); endmodule\n", fixed: "module top(input [7:0] signal); child u_child (.data(signal)); endmodule\n", raw: /^Instance of module must be named/, expected: "模块例化缺少实例名" },
  { name: "变量未声明", extension: "sv", source: "module top(input signal, output reg result); always @* result = nonexistent; endmodule\n", fixed: "module top(input signal, output reg result); always @* result = signal; endmodule\n", raw: /^Can't find definition of variable:/, expected: "未找到变量 'nonexistent' 的定义" },
  { name: "常量位宽", extension: "sv", source: "module top(output [3:0] result); assign result = 8'hff; endmodule\n", fixed: "module top(output [3:0] result); assign result = 4'hf; endmodule\n", raw: /CONST.*generates 8 bits/, expected: "赋值目标为 4 位，右侧常量“8'hff”为 8 位，只会保留低 4 位。" },
  { name: "拼接位宽", extension: "sv", source: "module top(input [7:0] signal, output [3:0] result); assign result = {4'b0, signal}; endmodule\n", fixed: "module top(input [7:0] signal, output [11:0] result); assign result = {4'b0, signal}; endmodule\n", raw: /REPLICATE generates 12 bits/, expected: "赋值目标为 4 位，右侧拼接／复制表达式为 12 位，只会保留低 4 位。" },
  { name: "选择越界", extension: "sv", source: "module top(input [7:0] signal, output result); assign result = signal[9]; endmodule\n", fixed: "module top(input [7:0] signal, output result); assign result = signal[7]; endmodule\n", raw: /^Selection index out of range:/, expected: "选择索引 9:9 超出声明范围 7:0" },
  { name: "VHDL 声明缺分号", extension: "vhd", source: "entity top is end; architecture rtl of top is\nsignal aa:bit\nbegin end;\n", fixed: "entity top is end; architecture rtl of top is\nsignal aa:bit;\nbegin end;\n", raw: /missing ";" at end of object declaration/, expected: '声明末尾缺少 ";"' },
])("真实后端诊断与修正后的正常路径：$name", ({ extension, source, fixed, raw, expected }) => {
  fs.mkdirSync(path.resolve(".tmp"), { recursive: true });
  const root = fs.mkdtempSync(path.resolve(".tmp/diagnostic-message-"));
  roots.push(root);
  const file = path.join(root, `top.${extension}`);
  const request = { requestId: 10, root, files: [file], options: emptySyntaxCheckOptions,
    stubs: extension === "sv" ? [{ name: "child", source: "module child #(parameter WIDTH = 8)(input [WIDTH-1:0] data); endmodule\n" }] : [] };
  fs.writeFileSync(file, source);
  const result = runNodeSyntaxCheck(request);
  const diagnostic = result.diagnostics.find(item => raw.test(item.message));
  expect(diagnostic).toBeDefined();
  expect(diagnosticDisplayMessage(diagnostic!)).toBe(expected);
  expect(diagnostic!.ruleId).toMatch(extension === "sv" ? /^VERILATOR-/ : /^GHDL$/);
  expect(fs.readFileSync(file, "utf8")).toBe(source);
  fs.writeFileSync(file, fixed);
  const corrected = runNodeSyntaxCheck(request);
  expect(corrected.diagnostics.filter(item => item.severity === "error")).toEqual([]);
  expect(corrected.diagnostics.some(item => raw.test(item.message))).toBe(false);
});

it("Node CLI 后端使用未保存快照并返回原路径诊断", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-syntax-"));
  roots.push(root);
  const source = path.join(root, "top.sv");
  fs.writeFileSync(source, "module top; invalid verilog\n");
  const result = runNodeSyntaxCheck({
    requestId: 1,
    root,
    files: [source],
    stubs: [],
    options: emptySyntaxCheckOptions,
    snapshots: [{ file: source, content: "module top(input logic a, output logic b); assign b = a; endmodule\n", encoding: "utf8" }],
  });
  expect(result.checkedFiles).toBe(1);
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("Node CLI 将空端口连接归为提示", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-pin-"));
  roots.push(root);
  const source = path.join(root, "top.sv");
  fs.writeFileSync(source, "module top; child u(.full()); endmodule\n");
  const result = runNodeSyntaxCheck({
    requestId: 2,
    root,
    files: [source],
    stubs: [{ name: "child", source: "module child(output wire full); endmodule\n" }],
    options: emptySyntaxCheckOptions,
  });
  expect(result.diagnostics.find(item => item.ruleId === "VERILATOR-PINCONNECTEMPTY")?.severity).toBe("info");
});

it("Node CLI 过滤 Verilator 退出摘要但保留真实错误", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-exit-summary-"));
  roots.push(root);
  const source = path.join(root, "top.sv");
  fs.writeFileSync(source, "module top; invalid verilog\n");
  const result = runNodeSyntaxCheck({ requestId: 8, root, files: [source], stubs: [], options: emptySyntaxCheckOptions });
  expect(result.diagnostics.some(item => item.severity === "error")).toBe(true);
  expect(result.diagnostics.some(item => /^Exiting due to/i.test(item.message))).toBe(false);
});

it("Node CLI 按 entity 依赖排序并向 GHDL 提供 IP 黑盒", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-vhdl-"));
  roots.push(root);
  const consumer = path.join(root, "consumer.vhd");
  const ipConsumer = path.join(root, "ip-consumer.vhd");
  const provider = path.join(root, "provider.vhd");
  fs.writeFileSync(consumer, "library ieee; use ieee.std_logic_1164.all; entity consumer is port(a:in std_logic;b:out std_logic); end; architecture rtl of consumer is begin u: entity work. provider port map(a=>a,b=>b); end;\n");
  fs.writeFileSync(ipConsumer, "library ieee; use ieee.std_logic_1164.all; entity ip_consumer is port(clk:in std_logic;din:in std_logic;dout:out std_logic); end; architecture rtl of ip_consumer is begin u: entity work.fifo_256x8 port map(clk=>clk,din=>din,dout=>dout); end;\n");
  fs.writeFileSync(provider, "library ieee; use ieee.std_logic_1164.all; entity provider is port(a:in std_logic;b:out std_logic); end; architecture rtl of provider is begin b<=a; end;\n");
  const result = runNodeSyntaxCheck({
    requestId: 3,
    root,
    files: [consumer, ipConsumer, provider],
    stubs: [],
    vhdlStubs: [{ name: "fifo_256x8", source: "library ieee; use ieee.std_logic_1164.all; entity fifo_256x8 is port(clk:in std_logic;din:in std_logic;dout:out std_logic); end entity;\n" }],
    options: emptySyntaxCheckOptions,
  });
  expect(result.checkedFiles).toBe(3);
  expect(result.backends.find(backend => backend.name === "ghdl")?.files).toBe(3);
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});


it("Node CLI 在 package 使用者之前编译定义", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-package-"));
  roots.push(root);
  const consumer = path.join(root, "a_consumer.sv");
  const provider = path.join(root, "z_package.sv");
  fs.writeFileSync(consumer, "module top; import types::*; byte_t value; assign value = 8'h00; endmodule\n");
  fs.writeFileSync(provider, "package types; typedef logic [7:0] byte_t; endpackage\n");
  const result = runNodeSyntaxCheck({
    requestId: 4,
    root,
    files: [consumer, provider],
    stubs: [],
    options: emptySyntaxCheckOptions,
  });
  expect(result.checkedFiles).toBe(2);
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("Node CLI 后端启动失败返回 Error 和 failed，不冒充检查成功", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-missing-tools-"));
  roots.push(root);
  const source = path.join(root, "top.sv");
  fs.writeFileSync(source, "module top; endmodule\n");
  const previous = process.env.RTL_VIEWER_TOOLS;
  process.env.RTL_VIEWER_TOOLS = path.join(root, "missing-tools");
  try {
    const result = runNodeSyntaxCheck({ requestId: 5, root, files: [source], stubs: [], options: emptySyntaxCheckOptions });
    expect(result.checkedFiles).toBe(0);
    expect(result.backends[0]?.status).toBe("failed");
    expect(result.diagnostics.some(item => item.severity === "error" && item.message.includes("Verilator"))).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.RTL_VIEWER_TOOLS;
    else process.env.RTL_VIEWER_TOOLS = previous;
  }
});


it("Node CLI 依赖排序使用未保存快照中的定义", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-snapshot-order-"));
  roots.push(root);
  const consumer = path.join(root, "consumer.vhd");
  const provider = path.join(root, "provider.vhd");
  fs.writeFileSync(consumer, "entity consumer is end; architecture rtl of consumer is begin u: entity work.provider; end;\n");
  fs.writeFileSync(provider, "entity legacy is end;\n");
  const result = runNodeSyntaxCheck({
    requestId: 6,
    root,
    files: [consumer, provider],
    stubs: [],
    options: emptySyntaxCheckOptions,
    snapshots: [{ file: provider, content: "entity provider is end;\n", encoding: "utf8" }],
  });
  expect(result.checkedFiles).toBe(2);
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("Node CLI 在独立 architecture 之前分析对应 entity", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-node-split-entity-"));
  roots.push(root);
  const architecture = path.join(root, "a_rtl.vhd");
  const entity = path.join(root, "z_entity.vhd");
  fs.writeFileSync(architecture, "architecture rtl of split_entity is begin end architecture;\n");
  fs.writeFileSync(entity, "entity split_entity is end entity;\n");
  const result = runNodeSyntaxCheck({ requestId: 7, root, files: [architecture, entity], stubs: [], options: emptySyntaxCheckOptions });
  expect(result.checkedFiles).toBe(2);
  expect(result.diagnostics.filter(item => item.severity === "error")).toEqual([]);
});

it("真实 GHDL 从备选文件获取 package，只分析用户选中的重复 entity", () => {
  const request = syntaxFixture({
    "top.vhd": "entity top is end; use work.defs.all; architecture rtl of top is constant n:integer:=w; begin u:entity work.core; end;",
    "a.vhd": "entity core is end; architecture rtl of core is begin rejected_only <= 0; end;\npackage defs is constant w:integer:=8; end;",
    "b.vhd": "entity core is end; architecture rtl of core is begin end;",
  });
  const [top,a,b] = request.files;
  const originals = new Map(request.files.map(file => [file,fs.readFileSync(file,"utf8")]));
  for (const chosen of [b,a]) {
    const scope = syntaxScope(new Map([...originals].map(([file, source]) => [file,scanStructure(source,file)])), [], new Map([["core",chosen]]), "top");
    const selection = selectDesign(scope.index, scope.variants, false, file => originals.get(file));
    const content = (file: string) => selectedText(originals.get(file)!,selection.ranges.get(filePathKey(file)));
    const candidates = request.files.filter(file => !selection.excluded.has(filePathKey(file))).map(actual => ({actual,library:"work"}));
    const files = syntaxDependencyFiles(candidates,new Set(request.files.filter(file => scope.files.has(filePathKey(file)))), ({actual})=>content(actual));
    expect(files).toContain(top);
    const snapshots = files.filter(file=>selection.ranges.has(filePathKey(file))).map(file=>({file,content:content(file),encoding:"utf8"}));
    const result = runNodeSyntaxCheck({...request,files,snapshots});
    const errors = result.diagnostics.filter(d=>d.severity==="error");
    if (chosen===b) { expect(errors).toEqual([]); expect(result.checkedFiles).toBe(3); }
    else expect(errors).toContainEqual(expect.objectContaining({file:expect.stringMatching(/a\.vhd$/),message:expect.stringContaining("rejected_only")}));
    expect(fs.readFileSync(a,"utf8")).toBe(originals.get(a));
  }
});

it("真实 Verilator 对 bit_vector 两种方向及大小写不同的例化名称使用同一接口宽度", () => {
  const request=syntaxFixture({
    "core.vhd":"entity Core is port(i:in bit_vector(0 to 7); o:out bit_vector(7 downto 0)); end; architecture rtl of Core is begin o<=i; end;",
    "top.sv":"module top(input [7:0] d,output [7:0] q,r); Core a(.i(d),.o(q)); CORE b(.i(d),.o(r)); endmodule",
  });
  const stubs=buildStubs(request.files);
  expect(stubs.stubs.map(s=>s.name).sort()).toEqual(["CORE","Core"]);
  const result=runNodeSyntaxCheck({...request, ...stubs, top:"top"});
  expect(result.backends.map(b=>b.status)).toEqual(["completed","completed"]);
  expect(result.diagnostics.filter(d=>d.severity==="error" || d.ruleId.includes("WIDTH") || d.ruleId.includes("MODDUP"))).toEqual([]);
});

it("CLI 对同名 XCI 显示待选择边界，指定单个 XCI 后读取该目录的接口", () => {
  const request=syntaxFixture({"a/core.xci":"<component/>","a/core.v":"module core(input a); endmodule","b/core.xci":"<component/>","b/core.v":"module core(input b); endmodule"});
  const ips=request.files.filter(file=>file.endsWith(".xci"));
  const limits:SyntaxDiagnostic[]=[];
  expect(buildStubs(ips,undefined,[],limits)).toEqual({stubs:[],vhdlStubs:[]});
  expect(limits).toMatchObject([{ruleId:"ANALYSIS-BOUNDARY"}]);
  expect(buildStubs([ips[1]]).stubs[0].source).toContain("input wire b");
});
