import { expect, it } from "vitest";
import { analyzeFileFacts } from "../src/analysis/facts";
import { runProjectRules } from "../src/analysis/project-rules";

it("已知标量与向量检查两个方向，自定义和整数端口保持未知", () => {
  const top = analyzeFileFacts("top.sv", "module top(input s, input [7:0] v); child u(.narrow(v),.big(s),.typed(v),.count(v)); endmodule");
  for (const text of [
    "module child(input wire narrow, input [7:0] big, input custom_t typed, input integer count); endmodule",
    "module child(narrow,big,typed,count); input narrow; input [7:0] big; input custom_t typed; input integer count; endmodule",
  ]) {
    const result = runProjectRules([analyzeFileFacts("child.sv", text), top]).filter(item => item.ruleId === "10157-R-10-1");
    expect(result.map(item => item.message)).toEqual(["端口“narrow”位宽为 1，连接信号位宽为 8。", "端口“big”位宽为 8，连接信号位宽为 1。"]);
  }
});

it("跨文件参数重名和确定例化问题进入项目级诊断", () => {
  const files = [
    analyzeFileFacts("a.v", "module a; parameter WIDTH = 8; endmodule"),
    analyzeFileFacts("b.v", "module b; parameter WIDTH = 16; endmodule"),
  ];
  expect(runProjectRules(files).filter(item => item.ruleId === "10157-A-2-7")).toHaveLength(1);
});

it("参数化模块头与端口分开，以参数的实际声明行报告一次", () => {
  const make = (name: string) => analyzeFileFacts(name + ".v", `module ${name} #(
  parameter FIRST=1,
  parameter SECOND=2
) (input clk, output q); endmodule`);
  const diagnostics = runProjectRules([make("a"), make("b")]).filter(item => item.ruleId === "10157-A-2-7");
  expect(diagnostics.map(item => item.line)).toEqual([2, 3]);
  expect(diagnostics.map(item => item.message).join(" ")).not.toContain("“q”");
});

it("例化表达式、确定位宽差异和双向直连按实际端口检查", () => {
  const files = [
    analyzeFileFacts("child.v", "module child(input [7:0] a, input [7:0] b, input [7:0] expr, inout pad); endmodule"),
    analyzeFileFacts("top.v", "module top(input en); wire [7:0] a; wire [3:0] b; child u(.a(a), .b(b), .expr(a & en), .pad(en)); endmodule"),
  ];
  const diagnostics = runProjectRules(files);
  expect(diagnostics.map(item => item.ruleId)).toEqual(expect.arrayContaining(["10157-R-3-1", "10157-R-10-1", "10157-A-8-1"]));
  expect(diagnostics.filter(item => item.ruleId === "10157-R-10-1")).toHaveLength(1);
  expect(diagnostics.find(item => item.ruleId === "10157-R-10-1")?.message).toContain("“b”");
});

it("VHDL 输入悬空和未使用输出 open 分开判断", () => {
  const files = [
    analyzeFileFacts("child.vhd", "entity child is port(a : in bit; y : out bit; unused : out bit); end;"),
    analyzeFileFacts("top.vhd", "entity top is end; architecture rtl of top is signal q : bit; begin u1 : entity work.child port map(a => open, y => open, unused => open); u2 : entity work.child port map(a => '0', y => q, unused => open); end;"),
  ];
  const diagnostics = runProjectRules(files);
  expect(diagnostics.filter(item => item.ruleId === "9765-4.1-b")).toHaveLength(1);
  expect(diagnostics.filter(item => item.ruleId === "9765-4.1-c")).toHaveLength(0);
});

it("VHDL 先绑定位置项，再绑定大小写无关的命名项", () => {
  const child = analyzeFileFacts("child.vhd", "entity child is port(d : in bit; q : out bit; r : out bit); end;");
  const top = analyzeFileFacts("top.vhd", "entity top is end; architecture rtl of top is begin u : entity work.child port map('0', R => open); end;");
  expect(runProjectRules([child, top]).map(item => item.message)).toEqual(["未使用输出端口“q”宜显式写为 open。"]);
});

it("重复定义冲突时不猜测例化端口绑定", () => {
  const files = [
    analyzeFileFacts("a.v", "module child(input [7:0] a); endmodule"),
    analyzeFileFacts("b.v", "module child(input [3:0] a); endmodule"),
    analyzeFileFacts("top.v", "module top; wire [7:0] a; child u(.a(a)); endmodule"),
  ];
  expect(runProjectRules(files).filter(item => item.ruleId === "10157-R-10-1")).toHaveLength(0);
});

it("省略带默认值的 VHDL 输入时，仅报告真正缺少连接的输入", () => {
  const child = analyzeFileFacts("child.vhd", "entity child is port(a : in bit := '0'; b : in bit; y : out bit); end;");
  const top = analyzeFileFacts("top.vhd", "entity top is port(y : out bit); end; architecture rtl of top is begin u: entity work.CHILD port map(Y => y); end;");
  const diagnostics = runProjectRules([child, top]);
  expect(diagnostics.map(item => item.message)).toEqual(["输入端口“b”悬空。"]);
});

it("Verilog 同名大小写变体的模块和端口分别匹配", () => {
  const child = analyzeFileFacts("child.sv", "module child(input wire A, input wire [7:0] a); endmodule");
  const other = analyzeFileFacts("CHILD.sv", "module CHILD(input wire a); endmodule");
  const top = analyzeFileFacts("top.sv", "module top(input wire scalar, input wire [3:0] vector); child u(.A(scalar), .a(vector)); endmodule");
  expect(runProjectRules([child, other, top]).filter(item => item.ruleId === "10157-R-10-1").map(item => item.message))
    .toEqual(["端口“a”位宽为 8，连接信号位宽为 4。"]);
});

it("Verilog 例化 VHDL 实体时继续检查黑盒接口的确定位宽", () => {
  const entity = analyzeFileFacts("vchild.vhd", "entity vchild is port(data : in bit_vector(7 downto 0)); end;");
  const top = analyzeFileFacts("top.sv", "module top(input wire [3:0] data); vchild u(.data(data)); endmodule");
  expect(runProjectRules([entity, top])).toContainEqual(expect.objectContaining({
    ruleId: "10157-R-10-1", message: "端口“data”位宽为 8，连接信号位宽为 4。",
  }));
});
