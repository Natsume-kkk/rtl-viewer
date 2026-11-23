import { assignmentScope, interfaceScope, type AssignmentFacts, type CaseFacts, type FileFacts, type ProcessFacts } from "./facts";
import { signalWidths } from "./width";

/** 文件内只建一次引用与驱动索引。架构共享实体接口，各自保留局部对象。 */
export function ruleScopes(facts: FileFacts) {
  const key = (name: string) => facts.language === "vhdl" ? name.toLowerCase() : name;
  const scopes = new Map<string, ReturnType<typeof build>>();
  function build(scope: string) {
    const ports = facts.ports.filter(port => port.scope === interfaceScope(scope));
    return {
      processes: [] as ProcessFacts[],
      used: new Set<string>(),
      clocks: new Set<string>(),
      resets: new Set<string>(),
      registered: new Map<string, AssignmentFacts[]>(),
      outputs: new Map(ports.filter(port => ["out", "output"].includes(port.direction ?? "")).map(port => [key(port.name), port.name])),
      nonconstants: new Set(ports.map(port => key(port.name))),
      widths: signalWidths(facts, scope),
    };
  }
  function get(scope = "") {
    let data = scopes.get(scope);
    if (!data) { data = build(scope); scopes.set(scope, data); }
    return data;
  }
  for (const site of facts.instanceReadSites) get(site.scope).used.add(key(site.name));
  for (const item of facts.declarations) if (item.kind === "other") get(item.scope).nonconstants.add(key(item.name));
  for (const process of facts.processes) {
    const group = get(process.scope);
    group.processes.push(process);
    for (const clock of process.clocks) group.clocks.add(key(clock));
    for (const reset of process.resets) group.resets.add(key(reset));
    for (const event of process.sensitivity) for (const name of event.match(/[A-Za-z_]\w*/g) ?? []) group.used.add(key(name));
    if (process.sequential) for (const assignment of process.assignments) {
      const name = key(assignment.target);
      const writes = group.registered.get(name);
      if (writes) writes.push(assignment);
      else group.registered.set(name, [assignment]);
    }
  }
  for (const assignment of [...facts.concurrentAssignments, ...facts.processes.flatMap(process => process.assignments)]) {
    const used = get(assignmentScope(facts, assignment)).used;
    used.add(key(assignment.target));
    for (const name of assignment.reads) used.add(key(name));
    for (const name of assignment.conditionReads ?? []) used.add(key(name));
  }
  const recoveredCases = new Map<CaseFacts, boolean>();
  const stateRegisters = new Set<ProcessFacts>();
  const positions = new Map<ProcessFacts, number>();
  for (const item of facts.cases) {
    const process = item.processIndex === undefined ? undefined : facts.processes[item.processIndex];
    const selector = key(item.control);
    const writes = get(item.scope).registered.get(selector);
    if (!process || !writes) continue;
    let start = positions.get(process) ?? 0;
    const assignments = process.assignments;
    while (start < assignments.length && assignments[start].sourceOffset! < item.start) start++;
    let end = start;
    while (end < assignments.length && assignments[end].sourceOffset! < item.end) end++;
    positions.set(process, end);
    const branches = assignments.slice(start, end);
    const targets = new Set(branches.filter(a => key(a.expression.trim()) !== selector).map(a => key(a.target)));
    const write = writes.find(a => process === facts.processes[a.processIndex] && targets.has(selector)
      || process.combinational && targets.has(key(a.expression.trim())));
    if (!write) continue;
    const target = process.sequential ? selector : key(write.expression.trim());
    const guard = `case(${item.control}) ${facts.language === "vhdl" ? "others" : "default"}`;
    const recovered = branches.some(a => key(a.target) === target && a.conditions.includes(guard)
      && ![target, selector].includes(key(a.expression.trim())));
    recoveredCases.set(item, recovered);
    stateRegisters.add(facts.processes[write.processIndex]);
  }
  return { get, scopes, recoveredCases, stateRegisters };
}
