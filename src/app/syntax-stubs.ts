import type { InstanceInfo, ModuleInfo, ParameterInfo, PortInfo } from "../parser";
import { evaluateConstant } from "../parser/static-generate";
import { isVendorPrimitive } from "../model/vendor-primitives";
import type { ModuleIndex } from "../model";
import { sameFilePath } from "../file-path";
import { stripVhdlComments } from "../parser/vhdl";
import type { SyntaxStub, SyntaxDiagnostic } from "../ipc";
import catalogue from "./unisim-7series.json";

const interfaces: Record<string, typeof catalogue.LUT6_2> = catalogue;
const ieeeContext = "library ieee;\nuse ieee.std_logic_1164.all;\n";

interface Primitive {
  name: string;
  library: string;
  ports: Map<string, PortInfo>;
  parameters: Map<string, ParameterInfo>;
}

function collectPrimitives(modules: Iterable<ModuleInfo>, vhdl: boolean, target: (module: ModuleInfo, instance: InstanceInfo, name: string) => string | undefined) {
  const primitives = new Map<string, Primitive>();
  for (const module of modules) {
    if (!!module.vhdl !== vhdl) continue;
    for (const instance of module.instances) {
      if (!isVendorPrimitive(instance.module, vhdl)) continue;
      const name = vhdl ? instance.module.toUpperCase() : instance.module;
      const library = target(module, instance, name);
      if (library === undefined) continue;
      const key = `${library}.${name}`;
      let primitive = primitives.get(key);
      if (!primitive) {
        primitive = { name, library, ports: new Map(), parameters: new Map() };
        primitives.set(key, primitive);
      }
      if (interfaces[name]) continue;
      for (const [index, connection] of (instance.connections ?? []).entries()) {
        const port = connection.port ?? `port_${index}`;
        const direction = /^IO\d*$/i.test(port) ? "inout" : /^(?:O|Q)\d*$/i.test(port) ? "output" : "input";
        primitive.ports.set(vhdl ? port.toLowerCase() : port, { name: port, direction });
      }
      for (const [index, override] of (instance.parameterOverrides ?? []).entries()) {
        const parameter = override.name ?? `parameter_${index}`;
        primitive.parameters.set(vhdl ? parameter.toLowerCase() : parameter, { name: parameter, defaultValue: "0" });
      }
    }
  }
  return primitives.values();
}

export function verilogPrimitiveStubs(modules: Iterable<ModuleInfo>, occupied: ReadonlySet<string>): SyntaxStub[] {
  const primitives = collectPrimitives(modules, false, (_module, _instance, name) => occupied.has(name) ? undefined : "");
  return Array.from(primitives, ({ name, ports, parameters }) => {
    const signature = interfaces[name]?.verilog;
    if (!signature) return { name, source: verilogStub(name, [...ports.values()], [...parameters.values()]) };
    return { name, source: verilogBlackBox(name, signature.parameters, signature.ports) };
  });
}

function vhdlClauses({ generics, ports }: { generics: string[]; ports: string[] }): string {
  const clause = (kind: string, fields: string[]) => fields.length ? `\n  ${kind} (\n    ${fields.join(";\n    ")}\n  );` : "";
  return clause("generic", generics) + clause("port", ports);
}

export function vhdlSyntaxStubs(modules: ModuleInfo[], files: { file: string; library: string; content: string }[], ipStubs: SyntaxStub[]): SyntaxStub[] {
  const libraries = new Map(files.map(file => [file.file, file.library.toLowerCase()]));
  const entities = new Set(modules.filter(module => module.vhdl?.entity).map(module => `${libraries.get(module.file)}.${module.name.toUpperCase()}`));
  const stubs = ipStubs.filter(stub => !entities.has(`work.${stub.name.toUpperCase()}`));
  for (const stub of stubs) entities.add(`work.${stub.name.toUpperCase()}`);
  const mappedUnisim = [...libraries.values()].includes("unisim");
  const needsUnisim = !mappedUnisim && files.some(({ content }) => /\bunisim\b/i.test(content) &&
    /\b(?:library\s+(?:\w+\s*,\s*)*unisim\b|unisim\s*\.\s*vcomponents\b)/i.test(stripVhdlComments(content)));
  const componentPackage = "unisim.vcomponents";
  const primitives = collectPrimitives(modules, true, (module, instance, name) => {
    if (!instance.library) return needsUnisim && !interfaces[name] ? componentPackage : undefined;
    if (instance.library !== "work" && instance.library !== "unisim") return undefined;
    const library = instance.library === "work" ? libraries.get(module.file)! : "unisim";
    if ((library === "unisim" && mappedUnisim) || entities.has(`${library}.${name}`)) return undefined;
    return library;
  });
  const components: string[] = [];
  for (const { name, library, ports, parameters } of primitives) {
    const clauses = interfaces[name] ? vhdlClauses(interfaces[name].vhdl) : vhdlInterface([...ports.values()], [...parameters.values()]);
    if (library === componentPackage) components.push(`component ${name} is${clauses}\nend component;`);
    else stubs.push({ name, library, source: `${ieeeContext}entity ${name} is${clauses}\nend entity ${name};\n` });
  }
  if (needsUnisim) {
    for (const [name, signature] of Object.entries(interfaces)) {
      components.push(`component ${name} is${vhdlClauses(signature.vhdl)}\nend component;`);
    }
    stubs.push({ name: "VComponents", library: "unisim", source: `${ieeeContext}package VComponents is\n${components.join("\n")}\nend package;\n` });
  }
  return stubs;
}

function unknownVhdlPorts(ports: PortInfo[], parameters: ParameterInfo[]): PortInfo[] {
  const generics = new Set(parameters.map(parameter => parameter.name.toLowerCase()));
  return ports.filter(port => {
    const type = port.typeDeclaration ?? port.width;
    if (!type || port.scalar || /^(?:bit|boolean|std_(?:u)?logic)$/i.test(type)) return false;
    const width = verilogWidth(type, true);
    return !width || (width.match(/[A-Za-z_]\w*/g) ?? []).some(name => !generics.has(name.toLowerCase()));
  });
}

export function verilogEntityStubs(modules: Iterable<ModuleInfo>, occupied: ReadonlySet<string>, limitations?: SyntaxDiagnostic[], referenced?: ReadonlySet<string>, index?: ModuleIndex) {
  const entities = new Map<string, ModuleInfo[]>();
  for (const module of modules) {
    if (!module.vhdl?.entity) continue;
    const key = module.name.toLowerCase();
    const definitions = entities.get(key) ?? [];
    definitions.push(module);
    entities.set(key, definitions);
  }
  const names = new Set([...entities.values()].map(parts => parts[0].name));
  for (const name of referenced ?? []) names.add(name);
  const warned = new Set<string>();
  const stubs: SyntaxStub[] = [];
  for (const name of names) {
    const parts = entities.get(name.toLowerCase());
    if (!parts || occupied.has(name)) continue;
    const bound = index?.resolve(name, "verilog");
    const module = bound ? parts.find(part => sameFilePath(part.file, bound.file)) : parts.length === 1 ? parts[0] : undefined;
    if (!module) continue;
    const unknown = unknownVhdlPorts(module.ports, module.parameters ?? []);
    if (unknown.length) {
      if ((!referenced || referenced.has(name)) && !warned.has(module.file + "|" + module.name)) {
        warned.add(module.file + "|" + module.name);
        for (const port of unknown) limitations?.push({
          file: module.file, line: port.line ?? module.line, column: 1, severity: "warning", ruleId: "ANALYSIS-BOUNDARY", source: "system",
          message: `混合语言分析受限：无法转换 ${module.name}.${port.name} 的类型 ${port.typeDeclaration ?? port.width}，已跳过此 entity 的 Verilog 黑盒。`,
        });
      }
      continue;
    }
    stubs.push({ name, source: verilogStub(name, module.ports, module.parameters ?? [], true) });
  }
  return stubs;
}

export function verilogStub(name: string, ports: PortInfo[], parameters: ParameterInfo[], vhdl = false): string {
  if (vhdl && unknownVhdlPorts(ports, parameters).length) return "";
  const parameterNames = new Map(parameters.map(parameter => [parameter.name.toLowerCase(), parameter.name]));
  const parametersText = parameters.filter(parameter => validName(parameter.name)).map(parameter => {
    const value = verilogDefault(parameter.defaultValue, parameters, vhdl);
    return `${parameter.name}${value === undefined ? "" : ` = ${value}`}`;
  });
  const portsText = ports.filter(port => validName(port.name) && port.direction).map(port => {
    const kind = port.direction!.toLowerCase();
    const direction = kind === "in" || kind === "input" ? "input" : kind === "out" || kind === "output" || kind === "buffer" ? "output" : "inout";
    const width = verilogWidth(port.typeDeclaration ?? port.width, vhdl);
    const mappedWidth = vhdl ? width.replace(/[A-Za-z_]\w*/g, name => parameterNames.get(name.toLowerCase()) ?? name) : width;
    return `${direction} wire ${mappedWidth}${port.name}`;
  });
  return verilogBlackBox(name, parametersText, portsText);
}

function verilogBlackBox(name: string, parameters: string[], ports: string[]): string {
  const parameterList = parameters.length ? ` #(parameter ${parameters.join(", parameter ")})` : "";
  return `/* verilator lint_save */
/* verilator lint_off UNUSEDPARAM */
/* verilator lint_off UNUSEDSIGNAL */
/* verilator lint_off UNDRIVEN */
module ${name}${parameterList} (${ports.join(", ")});
endmodule
/* verilator lint_restore */
`;
}

export function vhdlStub(name: string, ports: PortInfo[], parameters: ParameterInfo[]): string {
  return `${ieeeContext}entity ${name} is${vhdlInterface(ports, parameters)}\nend entity ${name};\n`;
}

function vhdlInterface(ports: PortInfo[], parameters: ParameterInfo[]): string {
  const generics = parameters.filter(parameter => validVhdlName(parameter.name)).map(parameter => {
    const value = vhdlDefault(parameter.defaultValue, parameters);
    return `${parameter.name} : integer${value === undefined ? "" : ` := ${value}`}`;
  });
  const portList = ports.filter(port => validVhdlName(port.name) && port.direction).map(port => {
    const direction = port.direction!.toLowerCase();
    const vhdlDirection = direction === "in" || direction === "input" ? "in" : direction === "inout" ? "inout" : direction === "buffer" ? "buffer" : "out";
    return `${port.name} : ${vhdlDirection} ${vhdlType(port.width)}`;
  });
  return vhdlClauses({ generics, ports: portList });
}

function vhdlType(type: string | undefined): string {
  if (!type) return "std_logic";
  const trimmed = type.trim();
  const range = /^\[\s*(.+?)\s*:\s*(.+?)\s*\]$/.exec(trimmed);
  if (range) {
    const ascending = Number.isFinite(Number(range[1])) && Number.isFinite(Number(range[2])) && Number(range[1]) < Number(range[2]);
    return `std_logic_vector(${range[1]} ${ascending ? "to" : "downto"} ${range[2]})`;
  }
  if (/^std_(?:u)?logic_vector\s*\(/i.test(trimmed)) return trimmed.replace(/^std_ulogic_vector/i, "std_logic_vector");
  if (/^(?:integer|natural|positive)$/i.test(trimmed)) return "integer";
  return "std_logic";
}

function validVhdlName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(name);
}

function verilogWidth(type: string | undefined, preserveDirection = false): string {
  if (!type) return "";
  const trimmed = type.trim();
  if (/^\[[^\]]+\]$/.test(trimmed)) return `${trimmed} `;
  const vector = /^(?:std_(?:u)?logic_vector|bit_vector|signed|unsigned)\s*\(\s*([\w\s+*/()-]+?)\s+(downto|to)\s+([\w\s+*/()-]+?)\s*\)$/i.exec(trimmed);
  if (vector) return preserveDirection || vector[2].toLowerCase() === "downto" ? `[${vector[1]}:${vector[3]}] ` : `[${vector[3]}:${vector[1]}] `;
  if (/^(?:integer|natural|positive)$/i.test(type.trim())) return "[31:0] ";
  return "";
}

function validName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name);
}

function verilogDefault(value: string | undefined, parameters: ParameterInfo[], vhdl: boolean): string | undefined {
  if (!value?.trim() || value.length > 8192) return undefined;
  if (/^"(?:[^"\\\r\n]|\\.)*"$/.test(value.trim())) return value.trim();
  const names = new Map(parameters.map(parameter => [vhdl ? parameter.name.toLowerCase() : parameter.name, parameter.name]));
  const text = vhdl ? value.trim().replace(/\btrue\b/gi, "1").replace(/\bfalse\b/gi, "0")
    .replace(/\brem\b/gi, "%") : value.trim();
  // 只转换共享的常量表达式子集；无法转换时保留无默认值的参数，由后端报告黑盒边界。
  const tokens = text.match(/\d*'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ?]+|'[01xXzZ]|\d[\d_]*|\$clog2|[A-Za-z_]\w*|\s+|[()+*/%<>=!~&|^?:-]/g);
  if (!tokens || tokens.join("") !== text) return undefined;
  const key = (token: string) => vhdl ? token.toLowerCase() : token;
  if (tokens.some(token => /^[A-Za-z_]\w*$/.test(token) && !names.has(key(token)))) return undefined;
  return tokens.map(token => names.get(key(token)) ?? token).join("");
}

function vhdlDefault(value: string | undefined, parameters: ParameterInfo[]): string | undefined {
  const text = verilogDefault(value, parameters, true);
  if (!text) return undefined;
  let unknown = false;
  const converted = text.replace(/\d*'[sS]?[bBoOdDhH][0-9a-fA-F_xXzZ?]+|'[01xXzZ]/g, literal => {
    const number = evaluateConstant(literal, new Map());
    if (number === undefined) unknown = true;
    return String(number);
  });
  if (unknown || !/^[\w\s()+*/%\-]+$/.test(converted)) return undefined;
  return converted.replaceAll("%", " rem ");
}
