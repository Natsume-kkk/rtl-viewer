#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runNodeSyntaxCheck } from "../src/app/node-syntax";
import type { FileFacts } from "../src/analysis/facts";
import { checkFile, analysisFailure } from "../src/analysis/check-file";
import type { RuleDiagnostic } from "../src/analysis/general-rules";
import { lineTotals } from "../src/analysis/statistics";
import { runProjectRules } from "../src/analysis/project-rules";
import { emptySyntaxCheckOptions, type SyntaxCheckResult, type SyntaxStub, type VhdlLibraryMapping } from "../src/ipc";
import { parseFile, parseFileDetail, parseXci } from "../src/parser";
import { filePathKey } from "../src/file-path";
import { ModuleIndex } from "../src/model";
import { verilogEntityStubs, verilogPrimitiveStubs, verilogStub, vhdlSyntaxStubs, vhdlStub } from "../src/app/syntax-stubs";
import { syntaxReportCsv, syntaxReportHtml } from "../src/app/syntax-report";
import { projectFiles, isGeneratedNetlist } from "../src/app/project-files";
import { readNodeSource } from "../src/app/node-source";

interface CliOptions {
  root: string;
  paths: string[];
  top?: string;
  defines: string[];
  includeDirs: string[];
  libraries: { library: string; file: string }[];
  verilatorArgs: string[];
  ghdlArgs: string[];
  external: boolean;
  html?: string;
  csv?: string;
}

export function main(argv: string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return 0;
  }
  const options = parseArgs(argv);
  const loadIssues = new Map<string, string>();
  const onIssue = (file: string, error: unknown) => loadIssues.set(file, error instanceof Error ? error.message : String(error));
  const scanned = [...new Set(options.paths.flatMap(target => collect(target, 0, onIssue)))].sort();
  const xci = scanned.filter(file => /\.xci$/i.test(file));
  const candidates = projectFiles({ hdl: scanned.filter(file => !/\.xci$/i.test(file)), xci, con: [] }).hdl;
  const sources = new Map<string, string>();
  function load(file: string): string | undefined {
    if (!sources.has(file) && !loadIssues.has(file)) {
      try { sources.set(file, readNodeSource(file)); }
      catch (error) { onIssue(file, error); }
    }
    return sources.get(file);
  }
  const files: string[] = [];
  const root = path.resolve(options.root);
  const resolvedOptions = syntaxOptions(options);
  const facts: FileFacts[] = [];
  const builtin: RuleDiagnostic[] = [];
  for (const file of candidates) {
    const content = load(file);
    const generated = isGeneratedNetlist(file, content);
    if (!options.external || generated) sources.delete(file);
    if (generated) continue;
    files.push(file);
    if (content === undefined) continue;
    try {
      const checked = checkFile(file, content);
      facts.push(checked.facts);
      for (const diagnostic of checked.diagnostics) builtin.push(diagnostic);
    } catch (error) { builtin.push(analysisFailure(file, error)); }
  }
  if (!files.length && !loadIssues.size) {
    console.error("没有找到 HDL 源码文件。");
    return 2;
  }
  const libraries = new Map(resolvedOptions.vhdlLibraries.map(({ file, library }) => [filePathKey(file), library]));
  for (const diagnostic of runProjectRules(facts, libraries)) builtin.push(diagnostic);
  let external: SyntaxCheckResult = { requestId: 1, diagnostics: [], checkedFiles: 0, backends: [], cancelled: false };
  let preparationFailed = false;
  if (options.external) {
    const externalFiles = [...new Set([...files, ...resolvedOptions.vhdlLibraries.map(mapping => mapping.file)])].filter(file => load(file) !== undefined);
    try {
      const limits: SyntaxCheckResult["diagnostics"] = [];
      external = runNodeSyntaxCheck({
        requestId: 1, root, files: externalFiles, top: options.top, options: resolvedOptions,
        ...buildStubs([...externalFiles, ...xci], load, resolvedOptions.vhdlLibraries, limits),
      }, file => sources.get(file)!);
      external.diagnostics.push(...limits);
    } catch (error) {
      external.diagnostics.push({ file: "", line: 1, column: 1, severity: "error", ruleId: "SYSTEM", source: "system", message: `外部检查准备失败：${String(error)}` });
      preparationFailed = true;
    }
  }
  const issues = Array.from(loadIssues, ([file, reason]) => ({ file, reason }));
  const context = { options: resolvedOptions, facts, issues, scope: { name: "命令行范围", discoveredHdl: files.length, selectedHdl: files.length } };
  const diagnostics = external.diagnostics.concat(builtin);
  const result: SyntaxCheckResult = { ...external, diagnostics };
  for (const { file, reason } of issues) console.error(`${file}: ${reason}`);
  for (const diagnostic of diagnostics) {
    console.log(`${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: [${diagnostic.severity}] ${diagnostic.source} ${diagnostic.ruleId}: ${diagnostic.message}`);
  }
  const { codeLines, commentPercent } = lineTotals(facts);
  console.log(`Summary: ${diagnostics.filter(item => item.severity === "error").length} errors, ${diagnostics.filter(item => item.severity === "warning").length} warnings, ${diagnostics.filter(item => item.severity === "info").length} info across ${facts.length} file(s); ${codeLines} code lines; comment ratio ${commentPercent}%.`);
  if (issues.length || facts.length !== files.length) console.log(`Selected ${files.length} HDL file(s), analyzed ${facts.length}; ${issues.length} load issue(s).`);
  if (external.omittedDiagnostics) console.log(`另有 ${external.omittedDiagnostics} 条外部诊断已省略。`);
  if (options.html) {
    fs.mkdirSync(path.dirname(path.resolve(options.html)), { recursive: true });
    fs.writeFileSync(options.html, syntaxReportHtml(root, result, new Date(), context));
    console.log(`HTML report: ${options.html}`);
  }
  if (options.csv) {
    fs.mkdirSync(path.dirname(path.resolve(options.csv)), { recursive: true });
    fs.writeFileSync(options.csv, syntaxReportCsv(result, context));
    console.log(`CSV report: ${options.csv}`);
  }
  if (issues.length || preparationFailed) return 2;
  return diagnostics.some(item => item.severity === "error") ? 1 : 0;
}

export function syntaxOptions(options: CliOptions) {
  return {
    ...emptySyntaxCheckOptions,
    top: options.top ?? "",
    defines: options.defines,
    includeDirs: options.includeDirs.map(directory => path.resolve(options.root, directory)),
    vhdlLibraries: options.libraries.map(mapping => ({ ...mapping, file: path.resolve(options.root, mapping.file) })),
    verilatorArgs: options.verilatorArgs,
    ghdlArgs: options.ghdlArgs,
  };
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { root: process.cwd(), paths: [], defines: [], includeDirs: [], libraries: [], verilatorArgs: [], ghdlArgs: [], external: true };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`${argument} 缺少参数`);
      return argv[++index];
    };
    if (argument === "--root") options.root = next();
    else if (argument === "--top") options.top = next();
    else if (argument === "--define") options.defines.push(next());
    else if (argument === "--include") options.includeDirs.push(next());
    else if (argument === "--library") {
      const [library, ...file] = next().split("=");
      options.libraries.push({ library, file: file.join("=") });
    } else if (argument === "--verilator-arg") options.verilatorArgs.push(next());
    else if (argument === "--ghdl-arg") options.ghdlArgs.push(next());
    else if (argument === "--no-external") options.external = false;
    else if (argument === "--html") options.html = next();
    else if (argument === "--csv") options.csv = next();
    else if (argument.startsWith("-")) throw new Error(`未知参数：${argument}`);
    else options.paths.push(argument);
  }
  if (!options.paths.length) options.paths.push(options.root);
  return options;
}

const GENERATED_DIR_SUFFIXES = [".runs", ".sim", ".cache", ".hw", ".gen", ".ip_user_files"];

export function collect(target: string, depth = 0, onIssue?: (file: string, error: unknown) => void): string[] {
  try { return collectEntries(target, depth, onIssue); }
  catch (error) {
    if (!onIssue) throw error;
    onIssue(path.resolve(target), error);
    return [];
  }
}

function collectEntries(target: string, depth: number, onIssue?: (file: string, error: unknown) => void): string[] {
  if (depth >= 64) throw new Error(`目录超过扫描深度上限：${target}`);
  const absolute = path.resolve(target);
  const stat = fs.statSync(absolute);
  if (stat.isFile()) return /\.(?:v|sv|vh|svh|vhd|vhdl|xci)$/i.test(absolute) ? [absolute] : [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || ["node_modules", "target", "dist", "release"].includes(entry.name) || GENERATED_DIR_SUFFIXES.some(suffix => entry.name.endsWith(suffix)) || entry.isSymbolicLink()) continue;
    const child = path.join(absolute, entry.name);
    if (entry.isDirectory()) files.push(...collect(child, depth + 1, onIssue));
    else if (entry.isFile() && /\.(?:v|sv|vh|svh|vhd|vhdl|xci)$/i.test(entry.name)) files.push(child);
  }
  return files;
}

export function buildStubs(files: string[], read: (file: string) => string | undefined = readNodeSource, libraries: VhdlLibraryMapping[] = [], limits?: SyntaxCheckResult["diagnostics"]): { stubs: SyntaxStub[]; vhdlStubs: SyntaxStub[] } {
  const stubs: SyntaxStub[] = [], ipVhdlStubs: SyntaxStub[] = [];
  const modules = files.filter(file => /\.(?:v|sv)$/i.test(file)).flatMap(file => parseFileDetail(read(file) ?? "", file));
  const occupied = new Set(modules.map(module => module.name));
  const ips = files.filter(file => /\.xci$/i.test(file)).flatMap(file => {
    const content = read(file);
    return content === undefined ? [] : [parseXci(content, file)];
  });
  const libraryByFile = new Map(libraries.map(mapping => [filePathKey(path.resolve(mapping.file)), mapping.library]));
  const index = new ModuleIndex(libraryByFile);
  index.addStructure(modules);
  for (const ip of ips) index.addIp(ip.name, ip.file);
  const reportedIps = new Set<string>();
  for (const ip of ips) {
    const file = ip.file;
    if (!index.resolve(ip.name)?.isIp) {
      if (!occupied.has(ip.name) && !reportedIps.has(ip.name)) {
        limits?.push({file, line: 1, column: 1, severity: "warning", ruleId: "ANALYSIS-BOUNDARY", source: "system",
          message: `分析受限：${ip.name} 对应多个 XCI，请在命令行输入中指定要检查的版本。`});
        reportedIps.add(ip.name);
      }
      continue;
    }
    const base = file.replace(/\.xci$/i, "");
    const dir = path.dirname(file);
    for (const candidate of [`${base}.v`, `${dir}/synth/${ip.name}.v`, `${dir}/sim/${ip.name}.v`, `${base}.veo`]) {
      if (!fs.existsSync(candidate)) continue;
      const source = read(candidate);
      if (source === undefined) continue;
      const modules = parseFile(source, candidate);
      const module = modules.find(item => item.name.toLowerCase() === ip.name.toLowerCase());
      if (module?.ports.length) {
        if (!occupied.has(ip.name)) stubs.push({ name: ip.name, source: verilogStub(ip.name, module.ports, module.parameters ?? []) });
        ipVhdlStubs.push({ name: ip.name, source: vhdlStub(ip.name, module.ports, module.parameters ?? []) });
      }
      break;
    }
  }
  for (const stub of stubs) occupied.add(stub.name);
  const vhdlFiles = files.filter(file => /\.vhdl?$/i.test(file)).map(file => ({
    file, library: libraryByFile.get(filePathKey(path.resolve(file))) ?? "work", content: read(file) ?? "",
  }));
  const entities = vhdlFiles.flatMap(({ file, content }) => parseFileDetail(content, file));
  const referenced = new Set(modules.flatMap(module => module.instances.map(instance => instance.module)));
  index.addStructure(entities);
  const entityStubs = verilogEntityStubs(entities, occupied, limits, referenced, index);
  stubs.push(...entityStubs);
  for (const stub of entityStubs) occupied.add(stub.name);
  const vhdlStubs = vhdlSyntaxStubs(entities, vhdlFiles, ipVhdlStubs);
  stubs.push(...verilogPrimitiveStubs(modules, occupied));
  return { stubs, vhdlStubs };
}

function printHelp(): void {
  console.log(`Usage: rtl-lint [options] <file-or-directory> [...]\n\n  --root DIR          工程根目录，默认当前目录\n  --top NAME         顶层模块\n  --define NAME[=V]  添加 Verilog 宏\n  --include DIR      添加 include 目录\n  --library LIB=FILE 添加 VHDL library 映射\n  --verilator-arg X  添加 Verilator 参数\n  --ghdl-arg X       添加 GHDL 参数\n  --no-external      仅运行内置规则\n  --html FILE        导出 HTML 报告\n  --csv FILE         导出 CSV 报告\n\n默认执行全部已实现的自动规则。`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
