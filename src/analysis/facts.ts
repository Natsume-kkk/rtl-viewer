import { parseFileDetail, type HdlLang, type ParameterInfo, type PortConnection, type PortInfo } from "../parser";
import { KEYWORDS, stripComments } from "../parser/verilog";
import { stripVhdlComments } from "../parser/vhdl";
import { analyzeExpression, parseVerilogProcess, parseVhdlProcess, processRanges } from "../parser/procedural";
import { expandStaticGenerate } from "../parser/static-generate";

export interface CodeStatistics {
  physicalLines: number;
  codeLines: number;
  commentOnlyLines: number;
  inlineCommentLines: number;
  blankLines: number;
  commentRatio: number;
}

export interface LineFacts {
  line: number;
  length: number;
  firstTabColumn?: number;
  trailingWhitespaceColumn?: number;
}

export interface AssignmentFacts {
  target: string;
  targetText: string;
  operator: string;
  line: number;
  processIndex: number;
  conditions: string[];
  conditionReads?: string[];
  reads: string[];
  expression: string;
  scope?: string;
  sourceOffset?: number;
  generateBranches?: number[];
  inactiveGenerate?: boolean;
}

export interface CaseFacts {
  startLine: number;
  start: number;
  end: number;
  scope?: string;
  processIndex?: number;
  control: string;
  hasDefault: boolean;
  fullyCovered: boolean;
  controlConstant: boolean;
  nonconstantLabel: boolean;
  defaultHasX: boolean;
  labels: string[];
  branches: { labels: string[]; isDefault: boolean }[];
}

export interface SourceSignature {
  kind: "delay" | "defparam" | "caseXZ" | "bufferPort" | "declarationInit" | "multiPortMapping" | "zLiteral" | "xzRelation" | "xzArithmetic" | "conditionXZ" | "absoluteInclude" | "fullCase" | "forbiddenType" | "repeatVariable" | "posedge" | "negedge" | "missingWidth" | "whileConstant" | "emptyStatement" | "spacing" | "multiStatement" | "enum" | "forNonconstant" | "forOtherArithmetic" | "forReset" | "zeroLoop" | "recursiveFunction" | "taskTiming" | "functionNonblocking" | "functionGlobalAssign" | "arrayExpression";
  line: number;
  column: number;
  text: string;
  subject?: string;
  scope?: string;
}

export interface DeclarationFacts {
  name: string;
  kind: "parameter" | "constant" | "other";
  line: number;
  scope?: string;
  defaultValue?: string;
  width?: string;
}

export interface AssignmentGap { target: string; line: number; guard?: string }

export interface ProcessFacts {
  kind: "always" | "process";
  startLine: number;
  scope?: string;
  endLine: number;
  sequential: boolean;
  combinational: boolean;
  explicitSensitivity: boolean;
  sensitivity: string[];
  hasResetBranch: boolean;
  resets: string[];
  assignmentGaps: AssignmentGap[];
  missingElse: boolean;
  clocks: string[];
  eventCount: number;
  localVariables: string[];
  assignments: AssignmentFacts[];
  issues: string[];
}

export interface DefinitionFacts {
  name: string;
  kind: "module" | "entity" | "architecture";
  line: number;
}

export interface InstanceFacts {
  module: string;
  library?: string;
  scope: string;
  line: number;
  connections: PortConnection[];
}

export interface FileFacts {
  file: string;
  language: HdlLang;
  statistics: CodeStatistics;
  commentLines: number[];
  lines: LineFacts[];
  eofNewline: boolean;
  firstNonEmptyComment: boolean;
  definitions: DefinitionFacts[];
  declarations: DeclarationFacts[];
  ports: (PortInfo & { scope?: string })[];
  parameters: (ParameterInfo & { scope?: string })[];
  instances: InstanceFacts[];
  processes: ProcessFacts[];
  cases: CaseFacts[];
  signatures: SourceSignature[];
  positionalInstanceLines: number[];
  concurrentAssignments: AssignmentFacts[];
  instanceReadSites: { name: string; line: number; scope?: string }[];
  initialCount: number;
  initialLines: number[];
  multiDeclarationLines: number[];
  functionTaskCount: number;
  caseCount: number;
  loopCount: number;
  generateCount: number;
  instanceCount: number;
  conditionalCompilationLine?: number;
  issues: string[];
}

export function analyzeFileFacts(file: string, content: string): FileFacts {
  const language = languageForFile(file);
  const clean = language === "vhdl" ? stripVhdlComments(content) : stripComments(content);
  const starts = lineStarts(content);
  const codeAnalysis = analyzeCodeLines(content, language);
  const scopes: { name: string; start: number; bodyStart: number; end: number }[] = [];
  const definitions: DefinitionFacts[] = [];
  const modules = parseFileDetail(content, file, ({ name, architecture, start, bodyStart, end }) => {
    const scope = architecture ? `${name}(${architecture})` : name;
    scopes.push({ name: identifierKey(scope, language), start, bodyStart, end });
    definitions.push({ name: architecture ?? name, kind: language === "verilog" ? "module" : architecture ? "architecture" : "entity", line: lineAt(starts, start) });
  });
  const processes: ProcessFacts[] = [];
  const issues: string[] = [];
  const conditionalCompilation = language === "verilog" ? /^[ \t]*`(?:ifdef|ifndef)\b/m.exec(clean) : null;
  let initialCount = 0;
  let functionTaskCount = 0;
  const initialLines: number[] = [];
  const declarations = declarationFacts(clean, language, starts, scopes);
  if (language === "verilog") {
    const declared = new Set(declarations.map(item => `${item.scope}|${item.name}`));
    for (const module of modules) for (const port of module.ports) {
      if (port.direction && !declared.has(`${module.name}|${port.name}`)) declarations.push({
        name: port.name, kind: "other", scope: module.name, line: port.line ?? module.line, width: port.width,
      });
    }
  }
  const constants = new Set([
    ...declarations.filter(item => item.kind !== "other").map(item => item.name),
    ...modules.flatMap(module => (module.parameters ?? []).map(parameter => parameter.name)),
  ]);
  const cases = caseFacts(clean, language, starts, constants, scopes);
  const ranges = processRanges(clean, language === "vhdl");
  for (const range of ranges) {
    const text = clean.slice(range.index, range.index + range.text.length);
    const head = text.trimStart();
    if (/^initial\b/.test(head)) {
      initialCount++;
      initialLines.push(lineAt(starts, range.index));
    }
    if (/^(?:function|task|procedure)\b/i.test(head)) functionTaskCount++;
    if (language === "vhdl" ? !/^process\b/i.test(head) : !/^always(?:_ff|_comb|_latch)?\b/.test(head)) continue;
    const parsed = language === "vhdl" ? parseVhdlProcess(text) : parseVerilogProcess(text);
    const startLine = lineAt(starts, range.index);
    const processIndex = processes.length;
    const assignments = parsed.assignments.map(assignment => ({
      target: assignment.target,
      targetText: assignment.targetText ?? assignment.target,
      operator: assignment.operator,
      line: lineAt(starts, range.index + assignment.index),
      processIndex,
      sourceOffset: range.index + assignment.index,
      conditions: assignment.conditions,
      conditionReads: assignment.conditions.flatMap(condition => {
        const expression = analyzeExpression(condition, language === "vhdl");
        return [...expression.reads, ...expression.blockedReads].map(name => {
          let identity = name;
          for (const binding of parsed.localBindings ?? []) {
            if (binding.name === name && binding.start <= assignment.index && assignment.index < binding.end) identity = binding.identity;
          }
          return identity;
        });
      }),
      reads: [...assignment.reads, ...assignment.blockedReads, ...assignment.selectorReads ?? []],
      expression: assignment.expression,
    }));
    const sensitivity = language === "vhdl"
      ? /^process\s*\(([^)]*)\)/i.exec(head)?.[1].split(",").map(item => item.trim().toLowerCase()).filter(Boolean) ?? []
      : /always[^@]*@\s*\(([^)]*)\)/.exec(head)?.[1].split(/,|\bor\b/).map(item => item.trim()).filter(Boolean) ?? [];
    const sequential = language === "vhdl" ? /rising_edge|falling_edge|'\s*event/i.test(text) : /\b(?:posedge|negedge)\b/.test(head);
    const combinational = !sequential;
    const hasResetBranch = resetBranch(text, language);
    const scope = scopeAtOffset(scopes, range.index);
    const processCases = cases.filter(item => item.start >= range.index && item.start < range.index + range.text.length);
    for (const item of processCases) item.processIndex = processIndex;
    const assignmentGaps = combinational ? conditionalAssignmentGaps(assignments, processCases, language, parsed.boundaries.length > 0, name => {
      const matches = (candidate: string) => identifierKey(candidate, language) === identifierKey(name, language);
      return modules.find(module => identifierKey(module.name, language) === interfaceScope(scope))?.ports.find(port => matches(port.name))?.width
        ?? declarations.find(item => item.scope === scope && matches(item.name))?.width;
    }) : [];
    const missingElse = combinational && !!parsed.missingElse;
    const resets = resetSignals(text, language);
    const clocks = language === "vhdl"
      ? [...text.matchAll(/(?:rising_edge|falling_edge)\s*\(\s*([A-Za-z_]\w*)|([A-Za-z_]\w*)\s*'\s*event/gi)].map(match => (match[1] ?? match[2]).toLowerCase())
      : [...head.matchAll(/\b(?:posedge|negedge)\s+([A-Za-z_]\w*)/g)].map(match => match[1]).filter(clock => !resets.includes(clock.toLowerCase()));
    const eventCount = language === "vhdl" ? (text.match(/rising_edge|falling_edge|'\s*event/gi) ?? []).length : clocks.length;
    processes.push({
      kind: language === "vhdl" ? "process" : "always",
      startLine,
      scope,
      endLine: lineAt(starts, range.index + range.text.length),
      sequential,
      combinational,
      explicitSensitivity: language === "vhdl" ? /^process\s*\(/i.test(head) : /@\s*\(/.test(head),
      sensitivity,
      hasResetBranch,
      resets,
      assignmentGaps,
      missingElse,
      clocks,
      eventCount,
      localVariables: parsed.locals ?? [],
      assignments,
      issues: parsed.boundaries.map(boundary => boundary.reason),
    });
    issues.push(...parsed.boundaries.map(boundary => `${startLine}: ${boundary.reason}`));
  }
  const caseCount = (clean.match(language === "vhdl" ? /\bcase\b[^;]*\bis\b/gi : /\b(?:case|casex|casez)\s*\(/g) ?? []).length;
  const loopCount = (clean.match(/\b(?:for|foreach|while|repeat|forever)\b/g) ?? []).length;
  const generateCount = (clean.match(/\bgenerate\b/gi) ?? []).length;
  const instanceCount = modules.reduce((count, module) => count + module.instances.length, 0);
  const multiDeclarationLines = multipleDeclarationLines(clean, language, starts);
  const signatures = [...sourceSignatures(clean, language, starts, scopes), ...absoluteIncludeSignatures(language === "verilog" ? stripComments(content, false) : clean, starts, scopes), ...advancedSignatures(clean, starts, language, constants, scopes)];
  const positionalInstanceLines = positionalInstances(clean, language, starts);
  const concurrentAssignments = continuousAssignments(clean, language, starts, ranges, scopes);
  if (language === "verilog") {
    markGenerateDrivers(clean, ranges, [...concurrentAssignments, ...processes.flatMap(process => process.assignments)]);
  }
  const instances = modules.flatMap(module => module.instances.map(instance => ({
    module: instance.module, ...(instance.library && { library: instance.library }),
    scope: instance.start === undefined ? identifierKey(module.name, language) : scopeAtOffset(scopes, instance.start),
    line: instance.line,
    connections: instance.connections ?? [],
  })));
  return {
    file,
    language,
    statistics: codeAnalysis.statistics,
    commentLines: codeAnalysis.commentLines,
    lines: lineFacts(content),
    eofNewline: content.length === 0 || content.endsWith("\n"),
    firstNonEmptyComment: firstNonEmptyIsComment(content, language),
    definitions,
    declarations,
    ports: modules.flatMap(module => module.ports.map(port => ({ ...port, scope: identifierKey(module.name, language) }))),
    parameters: modules.flatMap(module => (module.parameters ?? []).map(parameter => ({ ...parameter, scope: identifierKey(module.name, language) }))),
    instances,
    processes,
    cases,
    signatures,
    positionalInstanceLines,
    concurrentAssignments,
    instanceReadSites: instances.flatMap(instance => instance.connections.flatMap(connection =>
      (connection.expr.match(/[A-Za-z_]\w*/g) ?? []).map(name => ({ name, line: connection.line, scope: instance.scope })))),
    initialCount,
    initialLines,
    multiDeclarationLines,
    functionTaskCount,
    caseCount,
    loopCount,
    generateCount,
    instanceCount,
    ...(conditionalCompilation ? { conditionalCompilationLine: lineAt(starts, conditionalCompilation.index) } : {}),
    issues,
  };
}

function identifierKey(name: string, language: HdlLang): string {
  return language === "vhdl" ? name.toLowerCase() : name;
}

function markGenerateDrivers(clean: string, ranges: { index: number; text: string }[], assignments: AssignmentFacts[]): void {
  if (assignments.length < 2) return;
  const candidates = /\bif\s*\(/g;
  let range = 0, match: RegExpExecArray | null;
  while ((match = candidates.exec(clean))) {
    while (range < ranges.length && ranges[range].index + ranges[range].text.length <= match.index) range++;
    if (range === ranges.length || match.index < ranges[range].index) break;
    candidates.lastIndex = ranges[range].index + ranges[range].text.length;
  }
  if (!match) return;
  const events: { offset: number; branch: number; start: boolean; inactive: boolean }[] = [];
  const excluded = ranges.map(range => ({ start: range.index, end: range.index + range.text.length }));
  expandStaticGenerate(clean, 0, clean.length, new Map(), false, excluded, 0, (start, end, branch, inactive) => {
    if (start >= end) return;
    events.push({ offset: start, branch, start: true, inactive }, { offset: end, branch, start: false, inactive });
  });
  if (!events.length) return;
  events.sort((a, b) => a.offset - b.offset);
  assignments.sort((a, b) => a.sourceOffset! - b.sourceOffset!);
  let next = 0, inactive = 0;
  const active = new Set<number>();
  for (const assignment of assignments) {
    while (next < events.length && events[next].offset <= assignment.sourceOffset!) {
      const event = events[next++];
      if (event.start) active.add(event.branch);
      else active.delete(event.branch);
      if (event.inactive) inactive += event.start ? 1 : -1;
    }
    if (active.size) assignment.generateBranches = [...active];
    if (inactive) assignment.inactiveGenerate = true;
  }
}

function conditionalAssignmentGaps(assignments: AssignmentFacts[], cases: CaseFacts[], language: HdlLang, hasBoundaries: boolean, widthOf: (name: string) => string | undefined): AssignmentGap[] {
  const targets = new Map<string, AssignmentFacts[]>();
  for (const assignment of assignments) {
    const key = identifierKey(assignment.target, language);
    const group = targets.get(key);
    if (group) group.push(assignment);
    else targets.set(key, [assignment]);
  }
  const gaps: AssignmentGap[] = [];
  for (const group of targets.values()) {
    const whole = group.filter(item => identifierKey(item.targetText, language) === identifierKey(item.target, language));
    if (whole.some(item => !item.conditions.length)) continue;
    const selected = group.flatMap(item => {
      const suffix = /^[A-Za-z_]\w*\s*(.+)$/s.exec(item.targetText)?.[1];
      const range = suffix && bitRange(suffix, language);
      return range ? [{ range, item }] : [];
    });
    let uncovered: AssignmentFacts | undefined;
    if (!selected.length) {
      const writes = whole.length ? whole : group;
      if (incompletePaths(writes, cases, language)) uncovered = writes[0];
    } else {
      const width = whole.length ? widthOf(group[0].target) : undefined;
      const declared = width ? bitRange(width, language) : undefined;
      if (whole.length && !declared && incompletePaths(whole, cases, language)) uncovered = whole[0];
      else {
        const ranges = [...selected.map(({ range }) => range), ...(declared ? [declared] : [])];
        const boundaries = [...new Set(ranges.flatMap(([low, end]) => [low, end]))].sort((a, b) => a - b);
        for (const bit of boundaries.slice(0, -1)) {
          const covered = selected.filter(({ range: [low, end] }) => low <= bit && bit < end).map(({ item }) => item);
          if (!covered.length && !(declared && declared[0] <= bit && bit < declared[1])) continue;
          if (incompletePaths([...whole, ...covered], cases, language)) { uncovered = covered[0] ?? whole[0]; break; }
        }
      }
    }
    if (!uncovered) continue;
    const target = uncovered.target.replace(/^@local:\d+:/, "");
    const guard = uncovered.conditions.length === 1 ? uncovered.conditions[0] : undefined;
    const offset = uncovered.sourceOffset!;
    // case 标签与不支持的语句也会留下条件记录，只有能复原的 if 分支才说明具体路径。
    const knownGuard = !hasBoundaries && group.length === 1 && whole.length === 1 && guard && guard.length <= 100
      && !!uncovered.conditionReads?.length && !uncovered.conditionReads.some(name => targets.has(identifierKey(name, language)))
      && !cases.some(item => item.start <= offset && offset < item.end) && !/[\r\n]/.test(guard);
    gaps.push({ target, line: uncovered.line, ...(knownGuard ? { guard } : {}) });
  }
  return gaps;
}

function bitRange(text: string, language: HdlLang): [number, number] | undefined {
  const match = language === "vhdl"
    ? /^(?:[A-Za-z_]\w*\s*)?\(\s*(-?\d+)(?:\s+(to|downto)\s+(-?\d+))?\s*\)$/i.exec(text.trim())
    : /^\[\s*(-?\d+)(?:\s*(:)\s*(-?\d+))?\s*\]$/.exec(text.trim());
  if (!match) return undefined;
  const first = Number(match[1]), last = Number(match[3] ?? match[1]);
  if (language === "vhdl" && (match[2]?.toLowerCase() === "to" ? first > last : first < last)) return undefined;
  const end = Math.max(first, last) + 1;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || !Number.isSafeInteger(end)) return undefined;
  return [Math.min(first, last), end];
}

function incompletePaths(assignments: AssignmentFacts[], cases: CaseFacts[], language: HdlLang): boolean {
  if (!assignments.length || assignments.some(assignment => !assignment.conditions.length)) return false;
  const normalize = (text: string) => identifierKey(text.replace(/\s+/g, ""), language);
  const belongsTo = (assignment: AssignmentFacts, item: CaseFacts) =>
    assignment.sourceOffset !== undefined && item.start <= assignment.sourceOffset && assignment.sourceOffset < item.end
    && assignment.conditions.some(condition => condition.startsWith(`case(${item.control})`) || condition.startsWith(`${item.control} ==`));
  const ordinary = assignments.filter(assignment => !cases.some(item => belongsTo(assignment, item)));
  if (conditionsCoverAll(ordinary.map(assignment => assignment.conditions))) return false;
  return !cases.some(item => item.fullyCovered && item.branches.length && item.branches.every(branch => {
    const label = branch.isDefault ? `case(${item.control}) ${language === "vhdl" ? "others" : "default"}`
      : `${item.control} == ${branch.labels.join(language === "vhdl" ? "|" : ",")}`;
    return assignments.some(assignment => belongsTo(assignment, item) && assignment.conditions.length === 1
      && normalize(assignment.conditions[0]) === normalize(label));
  }));
}

function conditionsCoverAll(paths: string[][]): boolean {
  if (paths.some(path => path.length === 0)) return true;
  const condition = paths[0]?.[0];
  if (!condition || condition.startsWith("case(")) return false;
  const positive = paths.filter(path => path[0] === condition).map(path => path.slice(1));
  const negated = condition.startsWith("!(") && condition.endsWith(")") ? condition.slice(2, -1) : `!(${condition})`;
  const negative = paths.filter(path => path[0] === negated).map(path => path.slice(1));
  return positive.length > 0 && negative.length > 0 && conditionsCoverAll(positive) && conditionsCoverAll(negative);
}

function advancedSignatures(clean: string, starts: number[], language: HdlLang, constants: Set<string>, scopes: { name: string; start: number; end: number }[]): SourceSignature[] {
  const result: SourceSignature[] = [];
  const add = (kind: SourceSignature["kind"], index: number, text: string) => result.push({ kind, line: lineAt(starts, index), column: 1, text: text.slice(0, 200), scope: scopeAtOffset(scopes, index) });
  for (const match of clean.matchAll(/\bfor\s*\(([^)]*)\)([\s\S]*?)(?=\bfor\b|\bfunction\b|\btask\b|\balways|\binitial|\bendmodule\b|$)/g)) {
    const header = match[1], body = match[2];
    const [initial = "", condition = ""] = header.split(";");
    const loopVariable = /^\s*([A-Za-z_]\w*)\s*=.*/.exec(initial)?.[1];
    if (!constantExpression(initial, constants, language, loopVariable) || !constantExpression(condition, constants, language, loopVariable)) add("forNonconstant", match.index!, header);
    for (const assignment of body.matchAll(/\b([A-Za-z_]\w*)\s*(?:\+\+|--|=(?!=)|\+=|-=|\*=|\/=)/g)) {
      if (assignment[1] === loopVariable) add("forNonconstant", match.index!, assignment[0]);
      else add("forOtherArithmetic", match.index!, assignment[0]);
    }
    if (/rst|reset/i.test(body)) add("forReset", match.index!, body);
    if (/\b\w+\s*=\s*0\s*;\s*\w+\s*<\s*0\b/.test(header)) add("zeroLoop", match.index!, header);
  }
  if (language === "vhdl") {
    for (const match of clean.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;]+?)\s+loop\b([\s\S]*?)\bend\s+loop\b/gi)) {
      if (!constantExpression(match[2], constants, language)) add("forNonconstant", match.index!, match[2]);
      if (new RegExp(`\\b${match[1]}\\s*:=`, "i").test(match[3])) add("forOtherArithmetic", match.index!, match[3]);
      if (/rst|reset/i.test(match[3])) add("forReset", match.index!, match[3]);
    }
  }
  for (const match of clean.matchAll(/\b(function|task)\b([\s\S]*?)\bend\1\b/g)) {
    const kind = match[1], body = match[2], name = /\b([A-Za-z_]\w*)\s*(?:\(|;)/.exec(body)?.[1];
    const locals = new Set(name ? [name] : []);
    for (const declaration of body.matchAll(/\b(?:input|output|inout|reg|integer|logic|bit)\b([^;]+);/g)) {
      for (const segment of declaration[1].split(",")) {
        const local = (segment.replace(/\[[^\]]*\]/g, " ").match(/[A-Za-z_]\w*/g) ?? []).filter(name => !/^(?:input|output|inout|reg|integer|logic|bit|signed|unsigned)$/.test(name)).at(-1);
        if (local) locals.add(local);
      }
    }
    if (kind === "task" && /#\s*\d|@\s*\(/.test(body)) add("taskTiming", match.index!, body);
    if (kind === "function") {
      for (const assignment of body.matchAll(/(?:^|[;)]|\bbegin\b)\s*([A-Za-z_]\w*)(?:\s*\[[^\]]*\])?\s*(<=|=(?!=))/g)) {
        if (assignment[2] === "<=") add("functionNonblocking", match.index!, assignment[0]);
        if (!locals.has(assignment[1])) add("functionGlobalAssign", match.index!, assignment[0]);
      }
      const implementation = body.includes(";") ? body.slice(body.indexOf(";") + 1) : body;
      if (name && new RegExp(`\\b${name}\\s*\\(`).test(implementation)) add("recursiveFunction", match.index!, name);
    }
  }
  for (const match of clean.matchAll(/\b[A-Za-z_]\w*\[[^\]]*[+*/-][^\]]*\]/g)) {
    if (!match[0].includes(":") && !/^(?:wire|reg|logic|bit|signal|variable|input|output|inout|parameter|localparam)\b/.test(match[0])) add("arrayExpression", match.index!, match[0]);
  }
  return result;
}

function constantExpression(text: string, constants: Set<string>, language: HdlLang, loopVariable?: string): boolean {
  const withoutLiterals = text.replace(/\d+\s*'\s*[sS]?[bBoOdDhH][0-9a-fA-FxXzZ_]+/g, " ");
  return (withoutLiterals.match(/[A-Za-z_]\w*/g) ?? []).every(name => {
    if (name === loopVariable || /^(?:clog2|bits|size|len|ceil|floor|pow|min|max|abs|integer|int|to|downto)$/i.test(name)) return true;
    if (language === "vhdl") return [...constants].some(constant => constant.toLowerCase() === name.toLowerCase());
    return constants.has(name);
  });
}

function absoluteIncludeSignatures(content: string, starts: number[], scopes: { name: string; start: number; end: number }[]): SourceSignature[] {
  const result: SourceSignature[] = [];
  for (const match of content.matchAll(/\binclude\s+"(?:\/|[A-Za-z]:)[^"]*"/g)) {
    result.push({ kind: "absoluteInclude", line: lineAt(starts, match.index!), column: 1, text: match[0].slice(0, 200), scope: scopeAtOffset(scopes, match.index!) });
  }
  return result;
}

function caseFacts(clean: string, language: HdlLang, starts: number[], constants: Set<string>, scopes: { name: string; start: number; end: number }[]): CaseFacts[] {
  const result: CaseFacts[] = [];
  const constantNames = new Set(constants);
  if (language === "vhdl") {
    for (const match of clean.matchAll(/\btype\s+[A-Za-z_]\w*\s+is\s*\(([^)]*)\)/gi)) {
      for (const name of match[1].split(",")) constantNames.add(name.trim());
    }
  }
  const pattern = language === "vhdl" ? /\bcase\s+([\s\S]*?)\s+is\b([\s\S]*?)\bend\s+case\b/gi : /\b(?:case|casex|casez)\s*\(([^)]*)\)([\s\S]*?)\bendcase\b/g;
  for (const match of clean.matchAll(pattern)) {
    const control = match[1], body = match[2];
    const branches = language === "vhdl" ? vhdlCaseBranches(body) : verilogCaseBranches(body);
    const labels = branches.filter(branch => !branch.isDefault).flatMap(branch => branch.labels);
    const defaultText = language === "vhdl" ? /\bwhen\s+others\b([\s\S]*)/i.exec(body)?.[1] ?? "" : /\bdefault\b([\s\S]*)/.exec(body)?.[1] ?? "";
    const hasDefault = language === "vhdl" ? /\bwhen\s+others\b/i.test(body) : /\bdefault\b/.test(body);
    const scope = scopes.find(unit => unit.start <= match.index && match.index < unit.end);
    const entity = scope && scope.name.includes("(") ? scopes.find(unit => unit.name === interfaceScope(scope.name)) : undefined;
    const localSource = scope ? clean.slice(scope.start, scope.end) : clean;
    result.push({
      startLine: lineAt(starts, match.index!),
      start: match.index!,
      end: match.index! + match[0].length,
      scope: scopeAtOffset(scopes, match.index!),
      control: control.trim(),
      hasDefault,
      fullyCovered: hasDefault || caseFullyCovered(entity ? localSource + "\n" + clean.slice(entity.start, entity.end) : localSource, language, control, labels),
      controlConstant: language === "vhdl" ? /^\s*'/.test(control) : /^\s*(?:\d+'|\d)/.test(control),
      nonconstantLabel: labels.some(label => !constantExpression(label, constantNames, language)),
      defaultHasX: /'[hdboHDBO]?[0-9a-fA-FxXzZ_]*[xX]/.test(defaultText),
      labels,
      branches,
    });
  }
  return result;
}

function caseFullyCovered(clean: string, language: HdlLang, control: string, labels: string[]): boolean {
  if (!/^[A-Za-z_]\w*$/.test(control.trim()) || !labels.length) return false;
  if (language === "verilog") return verilogCaseFullyCovered(clean, control.trim(), labels);
  const name = control.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(`\\b(?:[A-Za-z_]\\w*\\s*,\\s*)*${name}(?:\\s*,\\s*[A-Za-z_]\\w*)*\\s*:\\s*(?:(?:in|out|inout|buffer)\\s+)?([A-Za-z_]\\w*)`, "i").exec(clean);
  const type = declaration?.[1].toLowerCase();
  if (!type) return false;
  let expected: string[] = [];
  if (type === "bit") expected = ["'0'", "'1'"];
  else if (type === "boolean") expected = ["false", "true"];
  else if (type === "std_logic" || type === "std_ulogic") expected = ["'u'", "'x'", "'0'", "'1'", "'z'", "'w'", "'l'", "'h'", "'-'"];
  else {
    const enumType = new RegExp(`\\btype\\s+${type}\\s+is\\s*\\(([^)]*)\\)`, "i").exec(clean);
    if (enumType) expected = enumType[1].split(",").map(item => item.trim().toLowerCase());
  }
  const actual = new Set(labels.map(label => label.trim().toLowerCase()));
  return expected.length > 0 && expected.every(label => actual.has(label));
}

function verilogCaseFullyCovered(clean: string, control: string, labels: string[]): boolean {
  const name = control.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(`\\b(?:reg|wire|logic|input|output|inout)\\s+(?:signed\\s+|unsigned\\s+)?(\\[[^\\]]+\\])?\\s*(?:[A-Za-z_]\\w*\\s*,\\s*)*${name}\\b`).exec(clean);
  if (!declaration) return false;
  const range = declaration[1] ? /^\[\s*(\d+)\s*:\s*(\d+)\s*\]$/.exec(declaration[1]) : undefined;
  if (declaration[1] && !range) return false;
  const width = range ? Math.abs(Number(range[1]) - Number(range[2])) + 1 : 1;
  if (width > 8) return false;
  const values = new Set<bigint>();
  for (const label of labels) {
    const value = caseLabelValue(label);
    if (value === undefined || value < 0 || value >= (1n << BigInt(width))) return false;
    values.add(value);
  }
  return values.size === 2 ** width;
}

function caseLabelValue(label: string): bigint | undefined {
  const text = label.trim().replaceAll("_", "");
  if (/^\d+$/.test(text)) return BigInt(text);
  const match = /^\d+\s*'\s*[sS]?([bBoOdDhH])([0-9a-fA-F]+)$/.exec(text);
  if (!match) return undefined;
  const base = match[1].toLowerCase(), digits = match[2];
  if (base === "b" && /^[01]+$/.test(digits)) return BigInt(`0b${digits}`);
  if (base === "o" && /^[0-7]+$/.test(digits)) return BigInt(`0o${digits}`);
  if (base === "h") return BigInt(`0x${digits}`);
  if (base === "d" && /^\d+$/.test(digits)) return BigInt(digits);
  return undefined;
}

function verilogCaseBranches(body: string): CaseFacts["branches"] {
  const labels: string[] = [];
  const tokens = [...body.matchAll(/\d+\s*'\s*[sS]?[bBoOdDhH][0-9a-fA-FxXzZ_]+|[A-Za-z_]\w*|\d[\d_]*|[():;{}\[\]]|<=|>=|==|!=|&&|\|\||[+\-*/|&^~?,=]/g)].map(match => ({ text: match[0], index: match.index! }));
  let depth = 0, parens = 0, brackets = 0, statementStart = true, labelStart = -1;
  for (const token of tokens) {
    if (token.text === "begin") {
      depth++;
      statementStart = false;
      continue;
    }
    if (token.text === "end") {
      depth = Math.max(0, depth - 1);
      statementStart = depth === 0;
      continue;
    }
    if (token.text === "(") { parens++; continue; }
    if (token.text === ")") { parens = Math.max(0, parens - 1); continue; }
    if (token.text === "[") { brackets++; continue; }
    if (token.text === "]") { brackets = Math.max(0, brackets - 1); continue; }
    if (token.text === ";") {
      if (depth === 0 && parens === 0 && brackets === 0) statementStart = true;
      continue;
    }
    if (token.text === ":") {
      if (statementStart && depth === 0 && parens === 0 && brackets === 0 && labelStart >= 0) {
        const label = body.slice(labelStart, token.index).trim();
        if (label) labels.push(label);
      }
      statementStart = false;
      labelStart = -1;
      continue;
    }
    if (statementStart && depth === 0 && parens === 0 && brackets === 0 && labelStart < 0) labelStart = token.index;
    if (!/^(?:if|else|case|casex|casez|endcase|for|while|repeat|forever)$/.test(token.text)) continue;
    statementStart = false;
    labelStart = -1;
  }
  return labels.map(text => ({ labels: text.split(",").map(item => item.trim()).filter(Boolean), isDefault: /^default\b/i.test(text) }));
}

function vhdlCaseBranches(body: string): CaseFacts["branches"] {
  const labels = [...body.matchAll(/\bwhen\s+([\s\S]*?)=>/gi)];
  return labels.map(label => ({ labels: label[1].split("|").map(item => item.trim()).filter(Boolean), isDefault: /^others\b/i.test(label[1].trim()) }));
}

function sourceSignatures(clean: string, language: HdlLang, starts: number[], scopes: { name: string; start: number; end: number }[]): SourceSignature[] {
  const result: SourceSignature[] = [];
  if (language === "vhdl") {
    for (const match of clean.matchAll(/\b(?:after|wait\s+for)\b/gi)) {
      const line = lineAt(starts, match.index);
      result.push({ kind: "delay", line, column: match.index - starts[line - 1] + 1, text: match[0], scope: scopeAtOffset(scopes, match.index) });
    }
  } else {
    // 名称中的 $、系统函数、宏名和转义标识符都不是类型关键字。
    const types = /\\\S+|`(?:define|undef|ifdef|ifndef|elsif)[ \t]+[A-Za-z_][\w$]*|(?<![\w$`])(?:typedef\s+)?(?:logic|bit|byte|shortint|longint|real|realtime|time|typedef|struct|enum|interface|class)(?![\w$])/g;
    const declarator = /\s*(?:(?:signed|unsigned)\b\s*)?(?:\[[^\][;]*\]\s*)*([A-Za-z_][\w$]*)/y;
    for (const match of clean.matchAll(types)) {
      if (match[0].startsWith("\\") || match[0].startsWith("`")) continue;
      const type = match[0].replace(/\s+/g, " ");
      declarator.lastIndex = match.index + match[0].length;
      const name = /(?:^| )(?:typedef|struct|enum)$/.test(type) ? undefined : declarator.exec(clean)?.[1];
      const line = lineAt(starts, match.index);
      result.push({ kind: "forbiddenType", line, column: match.index - starts[line - 1] + 1, text: type,
        ...(name && !KEYWORDS.has(name) ? { subject: name } : {}) });
    }
  }
  let offset = 0;
  for (const line of clean.split("\n")) {
    const lineNumber = lineAt(starts, offset);
    const text = line.trim().slice(0, 200);
    const add = (kind: SourceSignature["kind"], column = 1, index = offset) => result.push({ kind, line: lineNumber, column, text, scope: scopeAtOffset(scopes, index) });
    if (language === "verilog" && /#\s*\d/.test(line)) add("delay");
    if (/\bdefparam\b/.test(line)) add("defparam");
    if (/\b(?:casex|casez)\b/.test(line)) add("caseXZ");
    if (/:\s*buffer\b/i.test(line)) add("bufferPort");
    if (/\b(?:signal|variable)\b[^:]*:[^;]*:=/i.test(line)) add("declarationInit");
    if ((line.match(/=>/g) ?? []).length >= 2) add("multiPortMapping");
    const xz = language === "vhdl" ? /'\s*[xz?]/i.test(line) : /\b\d*'[hdboHDBO]?[0-9a-fA-FxXzZ_]*[xXzZ]/.test(line);
    if (language === "vhdl" ? /'\s*z/i.test(line) : /\b\d*'[hdboHDBO]?[0-9a-fA-FxXzZ_]*[zZ]/.test(line)) add("zLiteral");
    if (xz && /==|!=/.test(line)) add("xzRelation");
    if (xz && /\b(?:if|elsif|case|casex|casez|when)\b/i.test(line)) add("conditionXZ");
    if (xz && /[+*/-]/.test(line)) add("xzArithmetic");
    if (/\binclude\s+"(?:\/|[A-Za-z]:)/.test(line)) add("absoluteInclude");
    if (/full_case/i.test(line)) add("fullCase");
    if (/\benum\b/i.test(line) || language === "vhdl" && /\btype\s+[A-Za-z_]\w*\s+is\s*\(/i.test(line)) add("enum");
    if (/\brepeat\s*\(\s*[A-Za-z_]\w*\s*\)/.test(line)) add("repeatVariable");
    if (/\b(?:signal|variable)\b[^:]*:\s*(?:std_logic_vector|std_ulogic_vector)\s*(?:;|:=)/i.test(line)) add("missingWidth");
    if (/\bwhile\s+(?:true|false|\d+)\b/i.test(line)) add("whileConstant");
    if (/\bnull\s*;|\bbegin\s+end\b/i.test(line)) add("emptyStatement");
    if (/\S(?:<=|:=)\S|\s(?:<=|:=)\S|\S(?:<=|:=)\s/.test(line)) add("spacing");
    if ((line.match(/;/g) ?? []).length >= 2 && /<=|:=|=(?!=)/.test(line) && !/\bfor\s*\(/.test(line)) add("multiStatement");
    const posedge = /\bposedge\b|\brising_edge\b/i.exec(line);
    if (posedge) add("posedge", 1, offset + posedge.index);
    const negedge = /\bnegedge\b|\bfalling_edge\b/i.exec(line);
    if (negedge) add("negedge", 1, offset + negedge.index);
    offset += line.length + 1;
  }
  return result;
}

function positionalInstances(clean: string, language: HdlLang, starts: number[]): number[] {
  const result: number[] = [];
  const lines = clean.split("\n");
  let offset = 0, block = "", blockLine = 0;
  for (const line of lines) {
    if (!block) {
      const start = language === "vhdl" ? /\bport\s+map\s*\(/i.exec(line) : /^\s*([A-Za-z_]\w*)\s+(?:#\s*\([^;]*?\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
      const excluded = language === "verilog" && /\b(?:module|always|if|case|casex|casez|assign|for|while|function|task|initial|and|or|not|nand|nor|xor|xnor|buf|bufif|notif|pullup|pulldown)\b/.test(line);
      if (start && !excluded) {
        block = line.slice(start.index);
        blockLine = lineAt(starts, offset);
      }
    } else block += line;
    if (block && line.includes(");")) {
      if (language === "vhdl" ? !block.includes("=>") : !/\.\s*[A-Za-z_]\w*\s*\(/.test(block)) result.push(blockLine);
      block = "";
    }
    offset += line.length + 1;
  }
  return result;
}

function continuousAssignments(clean: string, language: HdlLang, starts: number[], ranges: { index: number; text: string }[], scopes: { name: string; start: number; end: number }[]): AssignmentFacts[] {
  const result: AssignmentFacts[] = [];
  const pattern = language === "vhdl" ? /(?:^|;)\s*(?<base>[A-Za-z_]\w*)\s*<=\s*(?<rhs>[^;]+);/gmd
    : /\bassign\s+(?<base>[A-Za-z_][\w$]*)(?<select>(?:\s*\[[^\];]+\])*)\s*=\s*(?<rhs>[^;]+);/gd;
  for (const match of clean.matchAll(pattern)) {
    const { base, select = "", rhs } = match.groups!;
    const assignmentIndex = match.indices!.groups!.base[0];
    if (ranges.some(range => assignmentIndex >= range.index && assignmentIndex < range.index + range.text.length)) continue;
    const expression = analyzeExpression(rhs, language === "vhdl");
    const selectors = select ? analyzeExpression(select, false) : undefined;
    result.push({
      target: base, targetText: base + select, operator: language === "vhdl" ? "<=" : "=",
      line: lineAt(starts, assignmentIndex), processIndex: -1, conditions: [],
      reads: [...expression.reads, ...expression.blockedReads, ...(selectors?.reads ?? []), ...(selectors?.blockedReads ?? [])],
      expression: rhs, scope: scopeAtOffset(scopes, assignmentIndex), sourceOffset: assignmentIndex,
    });
  }
  return result;
}

function declarationFacts(clean: string, language: HdlLang, starts: number[], scopes: { name: string; start: number; bodyStart: number; end: number }[]): DeclarationFacts[] {
  const result: DeclarationFacts[] = [];
  if (language === "vhdl") {
    for (const match of clean.matchAll(/\b(?:signal|variable|constant)\s+([^:]+):\s*([^;]+)/gi)) {
      const [type, ...initial] = match[2].split(":=");
      const defaultValue = initial.length ? initial.join(":=").trim() : undefined;
      for (const name of match[1].split(",")) {
        const trimmed = name.trim();
        if (/^[A-Za-z_]\w*$/.test(trimmed)) result.push({ name: trimmed, kind: /^\s*constant\b/i.test(match[0]) ? "constant" : "other", line: lineAt(starts, match.index!), scope: scopeAtOffset(scopes, match.index!), width: type.trim(), defaultValue });
      }
    }
  } else {
    for (const match of clean.matchAll(/\b(?:reg|wire|integer|parameter|localparam|input|output|inout|logic|bit)\b([^;]+);/g)) {
      if (scopes.some(scope => scope.start <= match.index && match.index < scope.bodyStart)) continue;
      const kind = /^\s*(?:parameter|localparam)\b/.test(match[0]) ? "parameter" : "other";
      for (const segment of match[1].split(",")) {
        const name = (segment.replace(/\[[^\]]*\]/g, " ").replace(/=.*$/s, "").match(/[A-Za-z_]\w*/g) ?? []).filter(name => !/^(?:reg|wire|integer|parameter|localparam|input|output|inout|signed|unsigned|logic|bit)$/.test(name)).at(-1);
        const defaultValue = segment.includes("=") ? segment.slice(segment.indexOf("=") + 1).trim() : undefined;
        let width = name ? /\[[^\]]+\]/.exec(segment.slice(0, segment.lastIndexOf(name)))?.[0] : undefined;
        if (!width && name && kind === "other" && /^\s*(?:wire|reg|logic|bit)\b/.test(match[0])
          && /^\s*(?:(?:signed|unsigned)\s+)?[A-Za-z_]\w*\s*$/.test(segment.split("=")[0])) {
          width = /\[[^\]]+\]/.exec(match[1].split(",")[0])?.[0] ?? "[0:0]";
        }
        if (name) result.push({ name, kind, line: lineAt(starts, match.index!), scope: scopeAtOffset(scopes, match.index!), defaultValue, width });
      }
    }
  }
  return result;
}

function multipleDeclarationLines(clean: string, language: HdlLang, starts: number[]): number[] {
  const lines = clean.split("\n");
  const result: number[] = [];
  let inPort = false;
  let offset = 0;
  for (const line of lines) {
    if (language === "verilog") {
      if (/\b(?:input|output|inout|wire|reg)\b/.test(line) && line.includes(",") && line.includes(";")) result.push(lineAt(starts, offset));
    } else {
      if (!inPort && /\bport\s*\(/i.test(line)) inPort = true;
      if (inPort && (line.match(/;/g) ?? []).length >= 2) result.push(lineAt(starts, offset));
      if (inPort && line.includes(");")) inPort = false;
    }
    offset += line.length + 1;
  }
  return result;
}

function resetSignals(text: string, language: HdlLang): string[] {
  const conditions = resetConditions(text, language);
  return [...new Set(conditions.flatMap(condition => condition.match(/[A-Za-z_]\w*/g) ?? []).filter(isResetIdentifier).map(name => name.toLowerCase()))];
}

function resetBranch(text: string, language: HdlLang): boolean {
  const conditions = language === "vhdl"
    ? [...text.matchAll(/\b(?:if|elsif)\s+([\s\S]*?)\bthen\b/gi)].map(match => match[1])
    : [...text.matchAll(/\bif\s*\(([^)]*)\)/g)].map(match => match[1]);
  return conditions.some(condition => !/rising_edge|falling_edge|'\s*event/i.test(condition) && (condition.match(/[A-Za-z_]\w*/g) ?? []).some(isResetIdentifier));
}

function resetConditions(text: string, language: HdlLang): string[] {
  const conditions = language === "vhdl"
    ? [...text.matchAll(/\b(?:if|elsif)\s+([\s\S]*?)\bthen\b/gi)].map(match => match[1])
    : [...text.matchAll(/\bif\s*\(([^)]*)\)/g)].map(match => match[1]);
  const sensitivity = language === "vhdl" ? /^process\s*\(([^)]*)\)/i.exec(text.trimStart())?.[1] : /always[^@]*@\s*\(([^)]*)\)/.exec(text.trimStart())?.[1];
  if (sensitivity) conditions.push(sensitivity);
  return conditions;
}

function isResetIdentifier(name: string): boolean {
  const lower = name.toLowerCase();
  return /^(?:rst|reset)(?:n|p)?(?:_|$)/.test(lower) || /_(?:rst|reset)(?:n|p)?(?:_|$)/.test(lower) || /^(?:clear|preset)(?:n|p)?$/.test(lower);
}

export function interfaceScope(scope: string): string {
  return scope.split("(", 1)[0];
}

function scopeAtOffset(scopes: { name: string; start: number; end: number }[], offset: number): string {
  return scopes.find(scope => offset >= scope.start && offset < scope.end)?.name ?? "";
}

export function codeStatistics(content: string, language: HdlLang): CodeStatistics {
  return analyzeCodeLines(content, language).statistics;
}

function analyzeCodeLines(content: string, language: HdlLang): { statistics: CodeStatistics; commentLines: number[] } {
  if (!content) return { statistics: { physicalLines: 0, codeLines: 0, commentOnlyLines: 0, inlineCommentLines: 0, blankLines: 0, commentRatio: 0 }, commentLines: [] };
  const rawLines = content.split("\n");
  if (content.endsWith("\n")) rawLines.pop();
  let codeLines = 0, commentOnlyLines = 0, inlineCommentLines = 0, blankLines = 0;
  const commentedLines: number[] = [];
  let blockComment = false, string = false;
  for (const [lineIndex, raw] of rawLines.entries()) {
    let code = false, comment = false;
    for (let index = 0; index < raw.length;) {
      if (blockComment) {
        comment = true;
        if (raw[index] === "*" && raw[index + 1] === "/") {
          blockComment = false;
          index += 2;
        } else index++;
        continue;
      }
      if (string) {
        code = true;
        const char = raw[index++];
        if (language === "verilog" && char === "\\") index++;
        else if (char === '"') {
          if (language === "vhdl" && raw[index] === '"') index++;
          else string = false;
        }
        continue;
      }
      if (language === "verilog" && raw[index] === "/" && raw[index + 1] === "/") {
        comment = true;
        break;
      }
      if (language === "vhdl" && raw[index] === "-" && raw[index + 1] === "-") {
        comment = true;
        break;
      }
      if (raw[index] === "/" && raw[index + 1] === "*") {
        comment = true;
        blockComment = true;
        index += 2;
        continue;
      }
      if (raw[index] === '"') {
        code = true;
        string = true;
        index++;
        continue;
      }
      if (!/\s/.test(raw[index])) code = true;
      index++;
    }
    if (comment) commentedLines.push(lineIndex + 1);
    if (comment && code) inlineCommentLines++;
    else if (comment) commentOnlyLines++;
    else if (code) codeLines++;
    else blankLines++;
  }
  const commentCount = commentOnlyLines + inlineCommentLines;
  const denominator = codeLines + commentOnlyLines + inlineCommentLines * 2;
  return {
    statistics: {
      physicalLines: rawLines.length,
      codeLines: codeLines + inlineCommentLines,
      commentOnlyLines,
      inlineCommentLines,
      blankLines,
      commentRatio: denominator ? commentCount / denominator : 0,
    },
    commentLines: commentedLines,
  };
}

function lineFacts(content: string): LineFacts[] {
  if (!content) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines.map((raw, index) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const tab = line.indexOf("\t");
    const trailing = /\s+$/.exec(line);
    return {
      line: index + 1,
      length: line.length,
      firstTabColumn: tab < 0 ? undefined : tab + 1,
      trailingWhitespaceColumn: trailing ? trailing.index + 1 : undefined,
    };
  });
}

function firstNonEmptyIsComment(content: string, language: HdlLang): boolean {
  const first = content.split("\n").find(line => line.trim());
  if (!first) return true;
  const trimmed = first.trim();
  return language === "vhdl" ? trimmed.startsWith("--") || trimmed.startsWith("/*") : trimmed.startsWith("//") || trimmed.startsWith("/*");
}

function languageForFile(file: string): HdlLang {
  return /\.(?:vhd|vhdl)$/i.test(file) ? "vhdl" : "verilog";
}

function lineStarts(content: string): number[] {
  const starts = [0];
  for (let index = 0; index < content.length; index++) if (content[index] === "\n") starts.push(index + 1);
  return starts;
}

function lineAt(starts: number[], position: number): number {
  let low = 0, high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= position) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

export function moduleScopeAt(facts: FileFacts, line: number, scope?: string): string {
  if (scope !== undefined) return scope;
  let fallback = "";
  for (const definition of facts.definitions) {
    if (definition.kind !== "architecture" && definition.line <= line) fallback = definition.name;
  }
  return fallback;
}

export function parameterSites(facts: FileFacts) {
  const sites = facts.parameters.map(item => ({ name: item.name, scope: item.scope ?? "", line: item.line ?? 1, defaultValue: item.defaultValue }));
  const seen = new Set(sites.map(item => `${item.scope}|${item.name}`));
  for (const item of facts.declarations) {
    if (item.kind !== "parameter") continue;
    const scope = item.scope ?? "", key = `${scope}|${item.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sites.push({ name: item.name, scope, line: item.line, defaultValue: item.defaultValue });
  }
  return sites;
}

export function assignmentScope(facts: FileFacts, assignment: AssignmentFacts): string {
  const process = assignment.processIndex >= 0 ? facts.processes[assignment.processIndex] : undefined;
  return assignment.scope ?? process?.scope ?? moduleScopeAt(facts, process?.startLine ?? assignment.line);
}

export function missingSensitivity(facts: FileFacts, process: ProcessFacts): string[] {
  if (!process.combinational || !process.explicitSensitivity || process.sensitivity.some(name => name === "*" || name === "all")) return [];
  const vhdl = facts.language === "vhdl";
  const key = (name: string) => vhdl ? name.toLowerCase() : name;
  const scope = moduleScopeAt(facts, process.startLine, process.scope);
  const excluded = new Set([
    ...vhdl ? ["true", "false"] : [],
    ...process.localVariables,
    ...facts.declarations.filter(item => item.kind !== "other" && moduleScopeAt(facts, item.line, item.scope) === scope).map(item => item.name),
    ...facts.parameters.filter(item => item.scope === interfaceScope(scope)).map(item => item.name),
  ].map(key));
  const sensitivity = new Set(process.sensitivity.map(key));
  const missing = new Set<string>();
  for (const assignment of process.assignments) {
    const controls = assignment.conditionReads ?? assignment.conditions.flatMap(condition => {
      const expression = analyzeExpression(condition, vhdl);
      return [...expression.reads, ...expression.blockedReads];
    });
    for (const read of [...assignment.reads, ...controls]) {
      const name = key(read);
      if (/^[A-Za-z_]\w*$/.test(name) && !excluded.has(name) && !sensitivity.has(name)) missing.add(name);
    }
  }
  return [...missing];
}

export function isProcessLocal(facts: FileFacts, assignment: AssignmentFacts): boolean {
  const process = facts.processes[assignment.processIndex];
  const key = (name: string) => facts.language === "vhdl" ? name.toLowerCase() : name;
  return !!process?.localVariables.some(name => key(name) === key(assignment.target));
}
