import fs from "node:fs";
import path from "node:path";
import { series7Primitives } from "../src/model/vendor-primitives.ts";

const vivado = process.argv[2];
if (!vivado) throw new Error("Usage: node scripts/generate-unisim-interfaces.mjs <Vivado installation>");
const src = path.join(vivado, "data");
const vcomponents = ["unisim_VCOMP.vhd", "unisim_retarget_VCOMP.vhd"]
  .map(file => fs.readFileSync(path.join(src, "vhdl/src/unisims", file), "utf8").replace(/--[^\n]*/g, ""))
  .join("\n");

const spaces = text => text.trim().replace(/\s+/g, " ");
function vhdlInterface(name) {
  const component = new RegExp("^[ \\t]*component\\s+" + name + "\\b([\\s\\S]*?)end\\s+component\\b", "im").exec(vcomponents);
  if (!component) throw new Error("Missing VComponents declaration: " + name);
  const clause = keyword => {
    const match = new RegExp("\\b" + keyword + "\\s*\\(([\\s\\S]*?)\\)\\s*;\\s*(?=port\\b|$)", "i").exec(component[1]);
    return match ? match[1].split(";").map(spaces) : [];
  };
  return { generics: clause("generic"), ports: clause("port") };
}

function verilogInterface(name) {
  const file = ["unisims", "retarget"].map(dir => path.join(src, "verilog/src", dir, name + ".v")).find(fs.existsSync);
  if (!file) throw new Error("Missing Verilog declaration: " + name);
  const source = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
    .replace(/^\s*`ifdef\s+XIL_TIMING\b([\s\S]*?)^\s*`endif\b/gm, (_, block) => block.split(/^\s*`else\b/m)[1] ?? "");
  const header = new RegExp("\\bmodule\\s+" + name + "\\s*(?:#\\s*\\(([\\s\\S]*?)\\)\\s*)?\\(([\\s\\S]*?)\\)\\s*;").exec(source);
  if (!header) throw new Error("Missing Verilog module header: " + name);
  const body = source.slice(header.index + header[0].length).split(/\b(?:function|task|endmodule)\b/)[0];
  const parameters = header[1] ? header[1].split(",").map(item => spaces(item).replace(/^parameter\s+/, ""))
    : [...body.matchAll(/^\s*parameter\s+([^;]+);/gm)].map(match => spaces(match[1]));
  const ports = header[2].split(",").map(spaces);
  if (!/^(?:input|output|inout)\b/.test(ports[0])) {
    const declarations = new Map();
    for (const match of body.matchAll(/^\s*(input|output|inout)\s+(?:wire\s+)?(\[[^\]]+\]\s*)?([^;]+);/gm)) {
      for (const port of match[3].split(",").map(spaces)) {
        declarations.set(port, spaces([match[1], match[2] ?? "", port].join(" ")));
      }
    }
    for (const [index, port] of ports.entries()) {
      if (!declarations.has(port)) throw new Error("Missing direction or width: " + name + "." + port);
      ports[index] = declarations.get(port);
    }
  }
  return { parameters, ports };
}

const catalogue = {};
for (const name of series7Primitives) {
  const verilog = verilogInterface(name), vhdl = vhdlInterface(name);
  if (!vhdl.ports.length || verilog.ports.some(port => !/^(input|output|inout)\b/.test(port))
    || [...verilog.parameters, ...verilog.ports].some(item => /[`;]/.test(item))) {
    throw new Error("Incomplete interface: " + name);
  }
  catalogue[name] = { verilog, vhdl };
}
fs.writeFileSync(new URL("../src/app/unisim-7series.json", import.meta.url), JSON.stringify(catalogue, null, 2) + "\n");
