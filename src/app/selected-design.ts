import { boundInstances, type ModuleIndex } from "../model";
import { filePathKey } from "../file-path";
import { detectLang, type SourceUnit } from "../parser";
import { stripComments } from "../parser/verilog";
import { stripVhdlComments } from "../parser/vhdl";
import type { RuleDiagnostic } from "../analysis/general-rules";

interface Span { start: number; end: number }

export function emptySelection() {
  return { excluded: new Set<string>(), limitedFiles: new Set<string>(), ranges: new Map<string, Span[]>(), limitations: [] as RuleDiagnostic[] };
}

export type SourceSelection = ReturnType<typeof emptySelection>;

/** 保留源字符的位置，同行后续单元及后端诊断可以直接跳回原文。 */
export function selectedText(source: string, spans?: Span[], forFacts = false): string {
  if (!spans?.length) return source;
  const chunks: string[] = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    chunks.push(source.slice(cursor, start));
    const mask = source.slice(start, end).replace(/[^\r\n]/g, " ");
    chunks.push(forFacts ? mask.replace(/ +(?=[\r\n])/g, "").replace(/ +$/, tail => end === source.length || /^[\r\n]/.test(source[end]) ? "" : tail) : mask);
    cursor = end;
  }
  chunks.push(source.slice(cursor));
  return chunks.join("");
}

function projectRequests(index: ModuleIndex) {
  const requests = new Map<string, Set<string | undefined>>();
  const inspected = new Set<string>();
  function visit(key: string, arch?: string) {
    const id = key + "|" + (arch ?? "");
    if (inspected.has(id)) return;
    inspected.add(id);
    const option = index.binding(key, arch).selected;
    if (!option) return;
    for (const instance of boundInstances(option)) {
      const child = index.instanceKey(option.file, instance);
      const variants = requests.get(child) ?? new Set();
      variants.add(instance.architecture);
      requests.set(child, variants);
      if (instance.architecture) visit(child, instance.architecture);
    }
  }
  for (const key of index.keys()) visit(key);
  return requests;
}

export function selectDesign(index: ModuleIndex, topRequests: ReadonlyMap<string, Set<string | undefined>>, all: boolean, read: (file: string) => string | undefined): SourceSelection {
  const result = emptySelection();
  const requests = all ? projectRequests(index) : topRequests;
  const removed = new Map<string, SourceUnit[]>();
  const unresolved = new Set<string>();
  for (const key of index.keys()) {
    const binding = index.binding(key);
    const requested = requests.get(key);
    if (binding.options.length < 2 && !requested?.size) continue;
    const variants = [...(requested ?? [undefined])].map(arch => index.binding(key, arch));
    const conflict = variants.find(variant => variant.problem);
    const choices = variants.flatMap(variant => variant.selected ?? []);
    const retained = new Set<SourceUnit>();
    if (conflict && (all || requested)) {
      const at = binding.definition ?? binding.parts[0];
      const reason = conflict.options.length ? "有多个候选，请在层级树中选择定义或实现" : conflict.problem!.split("\n")[0];
      result.limitations.push({file: at.file, line: at.line, column: 1, severity: "warning", ruleId: "ANALYSIS-BOUNDARY", source: "builtin", category: "analysis",
        message: `分析受限：${at.name}，${reason}。`});
    }
    if (binding.options.length < 2 && !conflict) continue;
    if (!choices.length) {
      if (!all && !requested) continue;
      const at = binding.parts[0];
      for (const part of binding.parts) unresolved.add(filePathKey(part.file));
      for (const unit of binding.definition?.structure?.units ?? []) if (!unit.architecture) retained.add(unit);
      // 一个源文件的条件编译可以由外部后端按宏配置选择，保留其原始预处理上下文。
      if (!at.vhdl && binding.parts.every(part => part.file === at.file)) continue;
    }
    for (const choice of choices) {
      for (const unit of choice.definition.structure?.units ?? []) if (!unit.architecture) retained.add(unit);
      if (choice.unit) retained.add(choice.unit);
    }
    for (const part of binding.parts) {
      for (const unit of part.structure?.units ?? []) {
        if (retained.has(unit)) continue;
        const list = removed.get(part.file) ?? [];
        list.push(unit);
        removed.set(part.file, list);
      }
    }
  }
  for (const [file, units] of removed) {
    const key = filePathKey(file);
    const source = read(file);
    if (source === undefined) continue;
    const vhdl = detectLang(file) === "vhdl";
    const clean = vhdl ? stripVhdlComments(source) : stripComments(source);
    const ranges: Span[] = [];
    let unsafe: SourceUnit | undefined;
    for (const unit of units.sort((a, b) => a.start - b.start)) {
      let start = unit.start;
      if (vhdl) {
        // 上下文项只属于紧随其后的设计单元，不带入后面的 package 或 architecture。
        const context = /(?:\b(?:library|use|context)\s+[a-z_][\w.,\s]*;\s*)+$/i.exec(clean.slice(0, start));
        if (context) start = context.index;
      }
      const body = clean.slice(start, unit.end);
      if (unit.incomplete || !vhdl && (/\x60(?:define|undef|include|ifdef|ifndef|elsif|else|endif|default_nettype|timescale|resetall|pragma)\b|\bmodule\b[\s\S]*\bmodule\b/.test(body)
        || clean.slice(0, start).trimEnd().endsWith("*)"))) unsafe ??= unit;
      ranges.push({start, end: unit.end});
    }
    const rest = selectedText(clean, ranges);
    // 只有文件级编译指令和注释时，不把被放弃的文件当作独立检查文件。
    const remainingCode = vhdl ? rest : rest.replace(/^\s*\x60(?:timescale|default_nettype|resetall|ifdef|ifndef|endif|else)\b[^\n]*/gm, "");
    if (!remainingCode.trim() || unsafe) result.excluded.add(key);
    if (result.excluded.has(key) && (unresolved.has(key) || unsafe && (rest.trim() || unsafe.incomplete))) result.limitedFiles.add(key);
    if (unsafe && (rest.trim() || unsafe.incomplete)) result.limitations.push({
      file, line: unsafe.line, column: 1, severity: "warning", ruleId: "ANALYSIS-BOUNDARY", source: "builtin", category: "analysis",
      message: "分析受限：重名定义与同文件源码的边界或编译指令无法安全分离，已跳过该文件。",
    });
    result.ranges.set(key, ranges);
  }
  return result;
}
