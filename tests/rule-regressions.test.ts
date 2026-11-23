import { expect, it } from "vitest";
import { checkFile } from "../src/analysis/check-file";
import { analyzeFileFacts } from "../src/analysis/facts";
import { runGeneralRules } from "../src/analysis/general-rules";
import { runGjb10157Rules, runGjb9765Rules } from "../src/analysis/gjb-rules";

const verilog = (source: string, file = "demo.v") => runGjb10157Rules(analyzeFileFacts(file, source));
const vhdl = (source: string, file = "demo.vhd") => runGjb9765Rules(analyzeFileFacts(file, source));
const ids = (source: string, file = "demo.v") => verilog(source, file).map(item => item.ruleId);
const vhdlIds = (source: string, file = "demo.vhd") => vhdl(source, file).map(item => item.ruleId);

it("限制类型提示定位声明对象，系统函数、转义名字和文本不触发", () => {
  const source = [
    "module demo(input wire clk);",
    "  logic signed [7:0] ready;",
    "  time timestamp;",
    "  initial $display(\"logic bit time\", $time, $realtime); // logic fake;",
    "  wire tag$time, \\debug.logic ;",
    "  `define SHOW $time",
    "  bit [3:0]",
    "    count;",
    "endmodule",
  ].join("\n");
  const diagnostics = verilog(source).filter(item => item.ruleId === "10157-R-2-8");
  expect(diagnostics.map(({ line, column }) => [line, column])).toEqual([[2, 3], [3, 3], [7, 3]]);
  for (const [i, [type, name]] of [["logic", "ready"], ["time", "timestamp"], ["bit", "count"]].entries()) {
    expect(diagnostics[i].message).toContain(type);
    expect(diagnostics[i].message).toContain(name);
    expect(diagnostics[i].message).toContain("GJB 10157");
  }
});

it("缺赋值提示定位具体信号和分支，复杂分支只陈述能确定的事实", () => {
  const source = ["module demo(input en, d, output reg q, r, covered);", "always @* begin", "  covered = d;", "  if (en) q = d;", "  if (!en) r = d;", "end", "endmodule"].join("\n");
  const gaps = runGeneralRules(analyzeFileFacts("demo.v", source)).filter(d => d.ruleId === "VLG-SY-004");
  expect(gaps.map(d => d.line)).toEqual([4, 5]);
  expect(gaps[0].message).toMatch(/“en”.*不成立.*“q”.*保留原值.*锁存器/);
  expect(gaps[1].message).toContain("“r”");
  expect(gaps.some(d => d.message.includes("covered"))).toBe(false);
  const conditional = "module demo; always @* case(sel) 1: q = a; default: r = b; endcase endmodule";
  const complex = runGeneralRules(analyzeFileFacts("demo.v", conditional)).filter(d => d.ruleId === "VLG-SY-004");
  expect(complex.map(d => d.message)).toEqual([expect.stringContaining("“q”"), expect.stringContaining("“r”")]);
  expect(complex.every(d => !d.message.includes("不成立"))).toBe(true);
  const bounded = "module demo; always @* begin if(en) q=d; for(i=0;i<4;i=i+1) q=a[i]; end endmodule";
  expect(runGeneralRules(analyzeFileFacts("demo.v", bounded)).filter(d => d.ruleId === "VLG-SY-004").every(d => !d.message.includes("不成立时"))).toBe(true);
});

it("锁存器混写建议只指向同一组合块内赋值覆盖不同的信号", () => {
  const separate = "module demo(input en, d, output reg q, y); always @* if(en) q=d; always @* y=d; endmodule";
  expect(ids(separate)).not.toContain("10157-A-7-1");
  const mixed = separate.replace("if(en) q=d; always @* y=d;", "begin if(en) q=d; y=d; end");
  expect(verilog(mixed)).toContainEqual(expect.objectContaining({ ruleId: "10157-A-7-1", message: expect.stringMatching(/“q”.*“y”/) }));
});

it("直接赋值的截断提示保留目标、来源和实际丢失的高位", () => {
  const diagnostic = verilog("module demo(input [31:0] din, output clipped); assign clipped = din; endmodule").find(d => d.ruleId === "10157-R-10-2");
  expect(diagnostic?.message).toBe("赋值目标“clipped”为 1 位，右侧“din”为 32 位，只会保留最低位。");
});

it("通用与 GJB 的多声明和 VHDL 缺赋值各显示一次并保留关联条款", () => {
  const declarations = checkFile("demo.v", "module demo;\nwire a,b;\nendmodule").diagnostics.filter(d => ["VLG-ST-007", "10157-A-1-7"].includes(d.ruleId));
  expect(declarations).toHaveLength(1);
  expect(declarations[0].relatedRuleIds).toEqual(["VLG-ST-007", "10157-A-1-7"]);
  const source = "architecture rtl of demo is begin process(all) begin\n  if enable = '1' then q <= d; end if;\nend process; end;";
  const gaps = checkFile("demo.vhd", source).diagnostics.filter(d => d.relatedRuleIds?.includes("9765-4.2-f"));
  expect(gaps).toHaveLength(1);
  expect(gaps[0]).toMatchObject({ line: 2, message: expect.stringMatching(/enable.*不成立.*“q”/) });
});

it("错误进制的 case 标签保留分析结果，覆盖率保持未知", () => {
  for (const label of ["2'b2", "3'o8", "4'da"]) {
    const facts = analyzeFileFacts("demo.v", `module demo(input sel); always @* case(sel) ${label}: q=1; endcase endmodule`);
    expect(facts.cases[0].fullyCovered).toBe(false);
    expect(runGjb10157Rules(facts)).toContainEqual(expect.objectContaining({ ruleId: "10157-R-9-6", message: expect.stringContaining(label) }));
  }
});

it("敏感列表的分隔符与语句内运算独立，列出所有遗漏信号", () => {
  const source = "module demo(input a,b,c,d,e,f, output reg q); always @(a) q=b|c|d|e|f; endmodule";
  expect(ids(source)).not.toContain("10157-R-11-5");
  expect(verilog(source).filter(item => item.ruleId === "10157-R-13-9")).toHaveLength(5);
  expect(ids(source.replace("@(a)", "@(a\n | b)"))).toContain("10157-R-11-5");
});

it("分别识别 VHDL 条件末尾的 else、延迟语句和进制字面量", () => {
  const wrap = (body: string) => `architecture rtl of demo is begin process(all) begin ${body} end process; end;`;
  const complete = "if a then if b then q<=x; else q<=y; end if; elsif c then q<=y; else q<=x; end if;";
  expect(vhdlIds(wrap(complete))).not.toContain("9765-4.8-d");
  expect(vhdlIds(wrap(complete.replace("else q<=y; end if;", "end if;")))).toContain("9765-4.8-d");
  expect(vhdlIds(wrap("q <= 16#10#;"))).not.toContain("9765-4.12-a");
  for (const body of ["q <= a after 5 ns;", "wait for 5 ns;"]) expect(vhdlIds(wrap(body))).toContain("9765-4.12-a");
});

it("异步置位和清零必须有两个独立的有效控制，普通时钟多路选择不视为状态机", () => {
  const reset = "module demo(input clk,reset_n,preset_n,d,output reg q); always @(posedge clk or negedge reset_n) if(!reset_n) q<=0; else q<=d; endmodule";
  const both = reset.replace("or negedge reset_n)", "or negedge reset_n or negedge preset_n)").replace("else q<=d", "else if(!preset_n) q<=1; else q<=d");
  expect(ids(reset)).not.toContain("10157-A-5-4");
  expect(ids(both)).toContain("10157-A-5-4");
  expect(ids(both.replace("or negedge preset_n", ""))).not.toContain("10157-A-5-4");
  const mux = "module demo(input clk, sel, output reg q); always @(posedge clk) case(sel) 0:q<=1; default:q<=0; endcase endmodule";
  expect(ids(mux)).not.toContain("10157-R-14-2");
  expect(ids(mux)).not.toContain("10157-R-14-3");
});

it("VHDL 的驱动与引用按 architecture 区分，名称不区分大小写", () => {
  const unit = (arch: string, entity: string) => `architecture ${arch} of ${entity} is signal DATA:bit; begin process(all) begin q<=data; end process; end;`;
  const source = ["entity A is port(q:out bit); end;", "entity B is port(q:out bit); end;", unit("rtl","A"), unit("rtl","B"), unit("sim","A")].join("\n");
  expect(vhdlIds(source)).not.toContain("9765-4.4-b");
  expect(vhdlIds(source)).not.toContain("9765-4.6-f");
  expect(runGeneralRules(analyzeFileFacts("demo.vhd", source)).map(item => item.ruleId)).not.toContain("VHD-SY-004");
});

it("VHDL 同一架构内用作复位的时钟进入 4.10-h", () => {
  const edge = "process(sys_clk) begin if rising_edge(sys_clk) then a<=d; end if; end process;";
  const clear = "process(clk,sys_clk) begin if sys_clk='1' then q<='0'; elsif rising_edge(clk) then q<=d; end if; end process;";
  expect(vhdlIds(`architecture rtl of demo is begin ${edge} ${clear} end;`)).toContain("9765-4.10-h");
  expect(vhdlIds(`architecture rtl of demo is begin ${edge} end; architecture sim of demo is begin ${clear} end;`)).not.toContain("9765-4.10-h");
});

it("自动敏感列表不误报，显式列表检查条件中的信号并排除常量", () => {
  expect(ids("module demo(input a, output reg y); always @(*) y=a; endmodule")).not.toContain("10157-R-13-9");
  const source = "module demo(input a, sel, output reg y); localparam ONE=1; always @(a) if (sel == ONE) y=a; else y=0; endmodule";
  const missing = verilog(source).filter(item => item.ruleId === "10157-R-13-9");
  expect(missing.map(item => item.message)).toEqual([expect.stringContaining("“sel”")]);
  expect(ids("module demo(input a, output reg y); always @(a) begin : body reg temp; temp=a; if(temp) y=a; else y=0; end endmodule")).not.toContain("10157-R-13-9");
});

it("VHDL 敏感列表只检查信号读取，不要求常量和局部变量", () => {
  const source = `entity demo is port(a, sel:in integer; y:out integer); end;
architecture rtl of demo is constant OFFSET:integer:=1;
begin process(a) variable temp:integer; begin
temp:=a+OFFSET; if sel=1 then y<=temp; else y<=0; end if;
end process; end;`;
  const facts = analyzeFileFacts("demo.vhd", source);
  for (const diagnostics of [runGeneralRules(facts), runGjb9765Rules(facts)]) {
    expect(diagnostics.filter(item => /敏感列表/.test(item.message)).map(item => item.message)).toEqual([expect.stringContaining("“sel”")]);
  }
});

it("VHDL 不把不同过程同名局部变量合并为驱动，但保留真实信号多驱动", () => {
  const source = `entity demo is port(a,b:in integer; y,z:out integer); end;
architecture rtl of demo is begin
process(a) variable temp:integer; begin temp:=a; y<=temp; end process;
process(b) variable temp:integer; begin temp:=b; z<=temp; end process; end;`;
  const diagnostics = (text: string) => {
    const facts = analyzeFileFacts("demo.vhd", text);
    return [...runGeneralRules(facts), ...runGjb9765Rules(facts)].filter(item => ["VHD-SY-004", "9765-4.6-f"].includes(item.ruleId));
  };
  expect(diagnostics(source)).toEqual([]);
  expect(diagnostics(source.replace("z<=temp", "y<=temp"))).toHaveLength(2);
});

it("异步复位边沿不计作时钟，只有不同目标混用复位才报警", () => {
  const source = `module demo(input logic clk, rst, d, output logic q, r);
always @(posedge clk or negedge rst) begin
  if (!rst) q <= 1'b0;
  else q <= d;
end
endmodule`;
  expect(ids(source)).not.toContain("10157-A-4-1");
  expect(ids(source)).not.toContain("10157-R-6-1");
  expect(ids(source.replace("else q <= d;", "else q <= d; q <= d;"))).not.toContain("10157-R-6-1");
  expect(ids(source.replace("else q <= d;", "else q <= d; r <= d;"))).toContain("10157-R-6-1");
  expect(ids(source.replace("  if (!rst)", "  q <= d; r <= d; if (!rst)"))).toContain("10157-R-6-1");
});

it("内置规则明确标注条件编译的检查范围", () => {
  const source = "module demo;\n`ifdef OTHER\ninitial q = 0;\n`endif\nendmodule\n";
  const diagnostics = runGeneralRules(analyzeFileFacts("demo.sv", source));
  expect(diagnostics).toContainEqual(expect.objectContaining({ ruleId: "ANALYSIS-BOUNDARY", message: expect.stringContaining("全部源码分支") }));
  expect(diagnostics).toContainEqual(expect.objectContaining({ ruleId: "VLG-SY-003" }));
});

it("字面量只在非法数字或可能截断时报告位宽问题", () => {
  const valid = `module demo;
reg [7:0] a;
always @* begin
  a = {8'd16, 2'd0, 10'd512, 8'b1, 8'h0f, 3'h0, 8'dx};
end
endmodule`;
  expect(ids(valid)).not.toContain("10157-R-9-6");
  expect(ids("module demo; reg [7:0] a; always @* a = 8'd256; endmodule")).toContain("10157-R-9-6");
  expect(ids("module demo; reg [3:0] a; always @* a = 4'b10101; endmodule")).toContain("10157-R-9-6");
  expect(ids("module demo; reg [2:0] a; always @* a = 3'hf; endmodule")).toContain("10157-R-9-6");
  expect(ids("module demo; reg [1:0] a; always @* a = 2'b2; endmodule")).toContain("10157-R-9-6");
  expect(ids("module demo; reg [7:0] a; always @* a = 8'd18446744073709551616; endmodule")).toContain("10157-R-9-6");
});

it("端口和层级规则不要求无例化的叶子模块，也不匹配未引用向量", () => {
  const source = `module demo(input wire [7:0] a, input wire [7:0] b, input wire sel, output reg q);
always @* if (sel) q = 1'b0; else q = 1'b1;
endmodule`;
  const diagnostics = verilog(source);
  expect(diagnostics.some(item => item.ruleId === "10157-A-3-1" || item.ruleId === "10157-A-3-2")).toBe(false);
  expect(diagnostics.map(item => item.ruleId)).not.toContain("10157-A-9-1");
  expect(diagnostics.map(item => item.ruleId)).not.toContain("10157-A-11-4");
  for (const expr of ["a[0]", "a[sel]", "(a == 8'd0)"]) {
    expect(ids(`module demo(input wire [7:0] a, input wire sel, output wire q); assign q = ${expr} && sel; endmodule`)).not.toContain("10157-A-9-1");
    expect(ids(`module demo(input wire [7:0] a, input wire sel, output reg q); always @* if (${expr}) q = 1'b1; endmodule`)).not.toContain("10157-A-11-4");
  }
  expect(ids("module demo(input [7:0] a, input sel, output q); assign q = a && sel; endmodule")).toContain("10157-A-9-1");
  expect(ids("module demo(input [7:0] a, output reg q); always @* if (a) q=1'b1; endmodule")).toContain("10157-A-11-4");
  expect(vhdlIds("package pkg is end;")).not.toContain("9765-4.2-a");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is begin u: entity work.child port map(o => open); end;")).not.toContain("9765-4.1-b");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is begin process(a) begin q <= d; end process; end;")).not.toContain("9765-4.2-d");
});

it("反馈检查区分 Verilog 大小写和不同位选，同时保留真实反馈", () => {
  expect(ids("module demo; wire A,a; assign A = a; endmodule")).not.toContain("10157-R-7-1");
  expect(ids("module demo; wire A,a; assign A = a; endmodule")).not.toContain("10157-R-7-2");
  expect(ids("module demo; reg [1:0] a; always @* a[0] = a[1]; endmodule")).not.toContain("10157-R-13-7");
  expect(ids("module demo; reg a; always @* a = a; endmodule")).toContain("10157-R-13-7");
  expect(ids("module demo; reg [1:0] a; always @* a[0] = a[0]; endmodule")).toContain("10157-R-13-7");
});

it("函数、循环和数组检查接受正常局部逻辑与常量范围", () => {
  const source = `module demo;
parameter WIDTH = 8;
wire [WIDTH-1:0] a;
function f;
  input a,b;
  reg tmp;
  begin
    if (a <= b) begin
      tmp = a;
      f = tmp;
    end
  end
endfunction
always @* for (i = 0; i < WIDTH; i = i + 1) begin end
endmodule`;
  const diagnostics = ids(source);
  expect(diagnostics).not.toContain("10157-R-13-3");
  expect(diagnostics).not.toContain("10157-R-13-4");
  expect(diagnostics).not.toContain("10157-R-12-5");
  expect(diagnostics).not.toContain("10157-R-12-1");
  expect(diagnostics).not.toContain("10157-A-13-1");
  expect(diagnostics).not.toContain("10157-A-1-6");
  const violations = ids("module demo; function f; begin g(); a <= 1; end endfunction assign a[1+2] = 1'b0; endmodule");
  expect(violations).toContain("10157-R-13-3");
  expect(violations).toContain("10157-R-13-4");
  expect(violations).not.toContain("10157-R-12-5");
  expect(violations).toContain("10157-A-13-1");
  const loop = vhdlIds("entity demo is end; architecture rtl of demo is begin process begin for i in 0 to 7 loop x := i; end loop; end process; end;");
  expect(loop).not.toContain("9765-4.7-a");
  expect(loop).not.toContain("9765-4.7-b");
  const integerFunction = ids("module demo; function integer clogb2(input integer bit_depth); begin for(clogb2=0; bit_depth>0; clogb2=clogb2+1) bit_depth=bit_depth>>1; end endfunction endmodule");
  expect(integerFunction).not.toContain("10157-R-12-5");
});

it("case 支持单行、常量参数、VHDL 标签和正规枚举", () => {
  const facts = analyzeFileFacts("demo.v", "module demo; localparam IDLE=0; reg q; always @* case(q) IDLE: q=0; default: q=1; endcase endmodule");
  expect(facts.cases).toHaveLength(1);
  expect(facts.cases[0].nonconstantLabel).toBe(false);
  const vhdlFacts = analyzeFileFacts("demo.vhd", "entity demo is end; architecture rtl of demo is type state_t is (IDLE,RUN); signal state:state_t; begin process(state) begin case state is when IDLE => state <= RUN; when choice => state <= IDLE; when others => state <= IDLE; end case; end process; end;");
  expect(vhdlFacts.cases[0].labels).toEqual(expect.arrayContaining(["IDLE", "choice"]));
  expect(vhdlFacts.cases[0].nonconstantLabel).toBe(true);
  expect(vhdlFacts.signatures.some(signature => signature.kind === "enum")).toBe(true);
});

it("case 数字标签不会被前一段 begin end 或嵌套分支拼接", () => {
  const source = `module demo;
reg [1:0] state;
reg condition;
reg result;
always @* case (state)
  2'd0: begin
    if (condition) result = 1'b0;
    else result = 1'b1;
  end
  2'd1: if (condition) begin result = 1'b1; end
  2'd2: result = 1'b0;
  default: result = 1'b0;
endcase
endmodule`;
  const facts = analyzeFileFacts("demo.v", source);
  expect(facts.cases).toHaveLength(1);
  expect(facts.cases[0].labels).toEqual(["2'd0", "2'd1", "2'd2"]);
  expect(facts.cases[0].nonconstantLabel).toBe(false);
  expect(ids(source)).not.toContain("10157-R-11-6");
  const expression = analyzeFileFacts("demo.v", "module demo; localparam A=0,B=1; reg state; always @* case (state) A+B: state = 0; endcase endmodule").cases[0];
  expect(expression.labels).toEqual(["A+B"]);
  expect(expression.nonconstantLabel).toBe(false);
  expect(analyzeFileFacts("demo.v", "module demo; reg state; always @* case (state) choice: state = 0; endcase endmodule").cases[0].nonconstantLabel).toBe(true);
});

it("复位、时钟、三态和端口类型只在对应上下文中报警", () => {
  const first = ids("module first; wire first; always @(posedge clk) first <= 1'b0; endmodule");
  expect(first).not.toContain("10157-A-2-4");
  expect(first).not.toContain("10157-A-5-2");
  expect(ids("module demo; always @(posedge clk) if (clear) q <= 1'b0; else q <= d; endmodule")).not.toContain("10157-R-6-2");
  expect(ids("module demo(clk_in,clk,q); input clk_in; output clk,q; assign clk=clk_in; always @(posedge clk) q<=1'b0; endmodule")).not.toContain("10157-R-4-1");
  const asyncReset = analyzeFileFacts("demo.v", "module demo; always @(posedge clk or negedge rst_n) if(!rst_n) q<=1'b0; else q<=d; endmodule");
  expect(asyncReset.processes[0].clocks).toEqual(["clk"]);
  expect(ids("module demo; reg source,clk; always @(posedge source) clk<=source; always @(posedge clk) source<=1'b0; always @(posedge clk) q<=1'b0; endmodule")).toContain("10157-R-4-1");
  expect(ids("module demo(pad,en,a); inout pad; input en,a; assign pad = en ? a : 1'bz; endmodule")).not.toContain("10157-R-8-2");
  expect(ids("module demo; reg a,en; always @* a = en ? 1'b1 : 1'bz; endmodule")).toContain("10157-R-8-2");
  expect(ids("module demo; logic a; endmodule", "demo.sv")).not.toContain("10157-R-3-2");
  expect(ids("module demo(input logic a); endmodule", "demo.sv")).not.toContain("10157-R-3-2");
  expect(ids("module demo; // `include \"/absolute/path\"\nendmodule")).not.toContain("10157-R-2-7");
  expect(ids("module demo; `include \"/absolute/path\"\nendmodule")).toContain("10157-R-2-7");
});

it("VHDL 并发语句不按行号判先后，局部变量仍检查首次赋值", () => {
  const concurrent = vhdlIds("entity demo is end;\narchitecture rtl of demo is begin\nprocess(all) begin a <= b; end process;\nb <= c;\nend;");
  expect(concurrent).not.toContain("9765-4.6-a");
  const initialized = vhdlIds("entity demo is end;\narchitecture rtl of demo is begin\nprocess\n variable tmp: bit;\nbegin\n tmp := a;\n b := tmp;\nend process;\nend;");
  expect(initialized).not.toContain("9765-4.6-a");
  const before = vhdlIds("entity demo is end;\narchitecture rtl of demo is begin\nprocess\n variable tmp: bit;\nbegin\n b := tmp;\n tmp := a;\nend process;\nend;");
  expect(before).toContain("9765-4.6-a");
});

it("端口位宽、logic 声明、并发读取和连续 assign 多驱动进入共享事实", () => {
  const ports = analyzeFileFacts("demo.v", "module demo(a,b); input [7:0] a,b; endmodule");
  expect(ports.ports).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "a", direction: "input", width: "[7:0]" }),
    expect.objectContaining({ name: "b", direction: "input", width: "[7:0]" }),
  ]));
  const logic = analyzeFileFacts("demo.sv", "module demo; logic unused; endmodule");
  expect(logic.declarations.map(declaration => declaration.name)).toContain("unused");
  const concurrent = analyzeFileFacts("demo.vhd", "entity demo is end;\narchitecture rtl of demo is begin\na <= b;\nend;");
  expect(concurrent.concurrentAssignments[0].reads).toContain("b");
  const drivers = runGeneralRules(analyzeFileFacts("demo.v", "module demo; wire a,b,c; assign a=b; assign a=c; endmodule"));
  expect(drivers.map(item => item.ruleId)).toContain("VLG-SY-005");
});

it("文件名规则同时支持 Windows 和 POSIX 路径", () => {
  expect(ids("module demo; endmodule", "D:\\project\\demo.v")).not.toContain("10157-A-2-1");
  expect(ids("module demo; endmodule", "D:/project/demo.v")).not.toContain("10157-A-2-1");
  expect(ids("module demo; endmodule", "D:\\project\\other.v")).toContain("10157-A-2-1");
});

it("条件覆盖按目标和互补分支判断，时序 if 不冒充组合逻辑", () => {
  expect(ids("module demo; always @(posedge clk) if (en) q <= d; endmodule")).not.toContain("10157-A-11-5");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is begin process(clk) begin if rising_edge(clk) then if en = '1' then q <= d; end if; end if; end process; end;")).not.toContain("9765-4.8-d");
  expect(runGeneralRules(analyzeFileFacts("demo.v", "module demo; always @* begin q = 0; if (sel) r = a; end endmodule")).map(item => item.ruleId)).toContain("VLG-SY-004");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is begin process begin q <= '0'; if sel = '1' then r <= a; end if; end process; end;")).toContain("9765-4.2-f");
  expect(runGeneralRules(analyzeFileFacts("demo.v", "module demo; always @* if (sel) q = a; else q = b; endmodule")).map(item => item.ruleId)).not.toContain("VLG-SY-004");
  expect(runGeneralRules(analyzeFileFacts("demo.vhd", "entity demo is end; architecture rtl of demo is begin process(all) begin if sel = '1' then q <= a; else q <= b; end if; end process; end;")).map(item => item.ruleId)).not.toContain("VHD-SY-003");
});

it("时钟域和多驱动按模块隔离，不把同文件当作同一设计单元", () => {
  const source = "module a; always @(posedge clk_a) q <= d; endmodule module b; always @(posedge clk_b) q <= d; endmodule";
  expect(ids(source)).not.toContain("10157-A-4-4");
  expect(runGeneralRules(analyzeFileFacts("demo.v", source)).map(item => item.ruleId)).not.toContain("VLG-SY-005");
  expect(ids("module demo; always @(posedge clk_a) q <= d; always @(posedge clk_b) r <= d; endmodule")).toContain("10157-A-4-4");
});

it("VHDL case、复位和行波时钟只在真实条件不满足时报警", () => {
  const full = "entity demo is end; architecture rtl of demo is signal a,q:bit; begin process(a) begin case a is when '0' => q <= '0'; when '1' => q <= '1'; end case; end process; end;";
  expect(vhdlIds(full)).not.toContain("9765-4.8-c");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is signal a,q:bit; begin process(a) begin case a is when '0' => q <= '0'; end case; end process; end;")).toContain("9765-4.8-c");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is begin process(clk,rst_a,rst_b) begin if rst_a = '1' then q <= '0'; elsif rst_b = '1' then q <= '0'; elsif rising_edge(clk) then q <= d; end if; end process; end;")).not.toContain("9765-4.6-g");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is signal clk,source:bit; begin clk <= source; process(clk) begin if rising_edge(clk) then q <= d; end if; end process; end;")).not.toContain("9765-4.9-g");
  const ripple = "entity demo is end; architecture rtl of demo is signal clk,source:bit; begin process(source_clk) begin if rising_edge(source_clk) then source <= d; end if; end process; clk <= source; process(clk) begin if rising_edge(clk) then q <= d; end if; end process; end;";
  expect(vhdlIds(ripple)).toContain("9765-4.9-g");
  expect(vhdlIds("entity foo is end; architecture rtl of foo is signal foo:bit; begin end;")).toContain("9765-4.5-b");
});

it("状态 default 和 parameter 字面量按条款目标检查", () => {
  expect(ids("module demo; reg [1:0] state; always @(posedge clk) case(state) 0: state <= 1; default: q <= 0; endcase endmodule")).toContain("10157-R-14-2");
  expect(ids("module demo; reg [1:0] state; always @(posedge clk) case(state) 0: state <= 1; default: state <= 0; endcase endmodule")).not.toContain("10157-R-14-2");
  expect(ids("module demo; parameter P = 1; endmodule")).toContain("10157-A-9-2");
  expect(ids("module demo; parameter P = 1'b1; endmodule")).not.toContain("10157-A-9-2");
});

it("两段式状态机按寄存器与下一状态的连接定位，default 可以在中间", () => {
  const source = `module demo(input clk); reg state, next_state;
always @(posedge clk) state <= next_state;
always @* case(state) default: next_state = state; 0: next_state = 1'b1; endcase
endmodule`;
  expect(ids(source)).toContain("10157-R-14-2");
  expect(ids(source.replace("default: next_state = state", "default: next_state = 1'b0"))).not.toContain("10157-R-14-2");
});

it("三元运算的条件按表达式实际位宽检查", () => {
  const check = (condition: string) => ids(`module demo(input [3:0] bus, input a,b, output q); assign q = ${condition} ? a : b; endmodule`);
  expect(check("bus")).toContain("10157-A-11-4");
  for (const condition of ["bus[1]", "(bus != 4'b0)", "(|bus)"]) expect(check(condition)).not.toContain("10157-A-11-4");
});

it("VHDL 的 case 完整覆盖只采用当前架构与所属实体中的类型", () => {
  const design = (entity: string, type: string) => `entity ${entity} is port(sel:in ${type}); end;
architecture rtl of ${entity} is begin process(all) begin case sel is when '0' => q<=a; when '1' => q<=b; end case; end process; end;`;
  const facts = analyzeFileFacts("both.vhd", design("first", "bit") + "\n" + design("second", "std_logic"));
  expect(facts.cases.map(item => item.fullyCovered)).toEqual([true, false]);
});

it("端口和声明注释按就近位置判断，文件头不再掩盖缺失", () => {
  const source = `-- file header
entity demo is
  port(a : in bit);
end;
architecture rtl of demo is
  -- documented b
  signal b : bit;
  signal c : bit; -- documented c
begin
end;`;
  const diagnostics = vhdl(source);
  expect(diagnostics.some(item => item.ruleId === "9765-4.13-b" && item.message.includes("“a”"))).toBe(true);
  expect(diagnostics.filter(item => item.ruleId === "9765-4.13-c")).toHaveLength(0);
});

it("确定位宽的不一致进入赋值、运算符和 case 分支检查", () => {
  const diagnostics = ids("module demo; wire [7:0] a; wire [3:0] b; assign a = b; assign q = a == b; assign r = a & b; always @* case(a) 4'd0: q = 0; endcase endmodule");
  expect(diagnostics).toEqual(expect.arrayContaining(["10157-R-10-2", "10157-R-9-1", "10157-R-9-2", "10157-R-11-3"]));
  const valid = ids("module demo; wire [7:0] a; assign a = 8'd1; assign q = a == 8'd0; assign r = a & 8'h0f; always @* case(a) 8'd0: q = 0; endcase endmodule");
  for (const id of ["10157-R-10-2", "10157-R-9-1", "10157-R-9-2", "10157-R-11-3"]) expect(valid).not.toContain(id);
});

it("异步复位边沿与进入条件保持一致", () => {
  expect(ids("module demo; always @(posedge clk or negedge rst_n) if (rst_n) q <= 0; else q <= d; endmodule")).toContain("10157-R-6-3");
  expect(ids("module demo; always @(posedge clk or negedge rst_n) if (!rst_n) q <= 0; else q <= d; endmodule")).not.toContain("10157-R-6-3");
});

it("VHDL 确定位宽和常量初始化引用按对象类型检查", () => {
  const source = "entity demo is end; architecture rtl of demo is signal a : std_logic_vector(7 downto 0); signal b : std_logic_vector(3 downto 0); signal input_value : integer; constant C : integer := input_value; constant D : integer := C; begin process(all) begin q <= a = b; end process; end;";
  const diagnostics = vhdlIds(source);
  expect(diagnostics).toContain("9765-4.6-b");
  expect(diagnostics.filter(id => id === "9765-4.6-c")).toHaveLength(1);
  expect(vhdlIds("entity demo is end; architecture rtl of demo is constant C : integer := 1; constant D : integer := C; begin end;")).not.toContain("9765-4.6-c");
  expect(vhdlIds("entity demo is end; architecture rtl of demo is signal a,b : std_logic_vector(7 downto 0); begin process(all) begin q <= a = b; end process; end;")).not.toContain("9765-4.6-b");
});

it("完整 case 不报警但分支漏赋目标仍报告覆盖不足", () => {
  for (const source of [
    "module demo; wire sel; always @* case (sel) 0: q = 0; default: q = 1; endcase endmodule",
    "module demo; wire sel; always @* case (sel) 0: q = 0; 1: q = 1; endcase endmodule",
  ]) expect(runGeneralRules(analyzeFileFacts("demo.v", source)).map(item => item.ruleId)).not.toContain("VLG-SY-004");
  expect(runGeneralRules(analyzeFileFacts("demo.v", "module demo; always @* case (sel) 0: q = 0; 1: r = 1; default: q = 1; endcase endmodule")).map(item => item.ruleId)).toContain("VLG-SY-004");
  const fullVhdl = "entity demo is end; architecture rtl of demo is signal a,q:bit; begin process(a) begin case a is when '0' => q <= '0'; when others => q <= '1'; end case; end process; end;";
  expect(runGeneralRules(analyzeFileFacts("demo.vhd", fullVhdl)).map(item => item.ruleId)).not.toContain("VHD-SY-003");
  expect(vhdlIds(fullVhdl)).not.toContain("9765-4.2-f");
  const missingVhdl = "entity demo is end; architecture rtl of demo is signal a,q,r:bit; begin process(a) begin case a is when '0' => r <= '0'; when others => q <= '1'; end case; end process; end;";
  expect(runGeneralRules(analyzeFileFacts("demo.vhd", missingVhdl)).map(item => item.ruleId)).toContain("VHD-SY-003");
});

it("同一行不同设计单元的边沿签名保持独立", () => {
  const verilog = "module a; always @(posedge clk) q <= d; endmodule module b; always @(negedge clk) q <= d; endmodule";
  expect(ids(verilog)).not.toContain("10157-A-4-1");
  expect(ids("module demo; always @(posedge clk) q <= d; always @(negedge clk) r <= d; endmodule")).toContain("10157-A-4-1");
  const vhdl = "entity a is end; architecture rtl of a is begin process(clk) begin if rising_edge(clk) then q <= d; end if; end process; end; entity b is end; architecture rtl of b is begin process(clk) begin if falling_edge(clk) then q <= d; end if; end process; end;";
  expect(vhdlIds(vhdl)).not.toContain("9765-4.9-i");
});
it("按位判断覆盖，同一向量的无条件位选不会掩盖其他位的缺失路径", () => {
  const check = (body: string) => runGeneralRules(analyzeFileFacts("m.sv", `module m(input logic en, input logic d, output logic [3:0] q);
    always_comb begin ${body} end
    endmodule`)).some(item => item.ruleId === "VLG-SY-004");
  expect(check("q[0] = d; if (en) q[1] = d;")).toBe(true);
  expect(check("q[3:1] = 0; if (en) q[2:0] = 0; else q[0] = d;")).toBe(false);
  expect(check("if (en) q = 0; else begin q[3:2] = 0; q[1:0] = 0; end")).toBe(false);
  expect(check("case (en) 1'b1: q[1:0] = 0; default: q[0] = d; endcase")).toBe(true);
  expect(check("case (en) 1'b1: q[1:0] = 0; default: begin q[1] = d; q[0] = d; end endcase")).toBe(false);
});

it("互斥 generate 分支的驱动不冲突，各分支内与独立驱动仍可冲突", () => {
  const check = (body: string) => runGeneralRules(analyzeFileFacts("m.sv", `module m #(parameter ENABLE = 1)(input a, input b, output y);
    ${body}
    endmodule`)).filter(item => item.ruleId === "VLG-SY-005");
  expect(check("if (1) begin : yes assign y = a; end else begin : no assign y = b; end")).toEqual([]);
  expect(check("if (ENABLE) always @(*) y = a; else always @(*) y = b;")).toEqual([]);
  expect(check("if (ENABLE) begin : yes assign y = a; assign y = b; end else assign y = b;")).toHaveLength(1);
  expect(check("if (ENABLE) assign y = a; else assign y = b; assign y = b;")).toHaveLength(1);
  expect(check("if (0) assign y = a; assign y = b;")).toEqual([]);
  expect(check("for (genvar i = 0; i < 2; i++) begin : items if (i) assign y = a; else assign y = b; end")).toHaveLength(1);
});

it("Verilog 位宽按精确名字查找，标量 Data 不使用向量 data 的位宽", () => {
  const facts = analyzeFileFacts("m.sv", "module m(input wire [7:0] data, input wire d, output wire [3:0] q); wire Data; assign Data = d; assign q = Data; endmodule");
  expect(runGjb10157Rules(facts).filter(item => item.ruleId === "10157-R-10-2").map(item => item.message))
    .toEqual(["赋值目标“q”为 4 位，右侧“Data”为 1 位，赋值时会扩展到 4 位。"]);
});
