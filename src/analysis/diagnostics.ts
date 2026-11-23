import type { RuleDiagnostic } from "./general-rules";
import { filePathKey } from "../file-path";

/** 两端位宽均确定时，说明赋值保留哪些位。 */
export function assignmentWidthEffect(targetBits: number, sourceBits: number): string {
  if (!Number.isSafeInteger(targetBits) || !Number.isSafeInteger(sourceBits) || targetBits < 1 || sourceBits < 1) return "";
  if (sourceBits < targetBits) return `，赋值时会扩展到 ${targetBits} 位`;
  if (sourceBits > targetBits) return targetBits === 1 ? "，只会保留最低位" : `，只会保留低 ${targetBits} 位`;
  return "";
}

/** 同一对象的等价规则共用一条诊断，保留所有条款来源。 */
export function deduplicateDiagnostics(diagnostics: RuleDiagnostic[]): RuleDiagnostic[] {
  const grouped = new Map<string, RuleDiagnostic>();
  const seen = new Set<string>();
  for (const diagnostic of diagnostics) {
    const family = diagnostic.ruleId === "9765-4.14-d" && !diagnostic.message.startsWith("本行包含") ? undefined : families.get(diagnostic.ruleId);
    const location = `${filePathKey(diagnostic.file)}|${diagnostic.line}|${family === "lineWidth" ? 0 : diagnostic.column}`;
    const identity = JSON.stringify([diagnostic.source, diagnostic.ruleId, location, diagnostic.severity, diagnostic.message]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const subject = diagnostic.message.match(/“[^”]+”/g)?.join("|") ?? "";
    const key = family ? JSON.stringify([family, location, subject]) : identity;
    const previous = grouped.get(key);
    if (!previous || (previous.relatedRuleIds ?? [previous.ruleId]).includes(diagnostic.ruleId)) {
      grouped.set(previous ? identity : key, diagnostic);
      continue;
    }
    const related = [...new Set([...previous.relatedRuleIds ?? [previous.ruleId], ...diagnostic.relatedRuleIds ?? [diagnostic.ruleId]])];
    const first = widthRank(previous.ruleId) <= widthRank(diagnostic.ruleId) ? previous : diagnostic;
    grouped.set(key, {
      ...first,
      severity: severityRank(previous.severity) < severityRank(diagnostic.severity) ? previous.severity : diagnostic.severity,
      relatedRuleIds: related,
      message: related.length > 1 ? `${first.message}（关联 ${related.filter(id => id !== first.ruleId).join("、")}）` : first.message,
    });
  }
  return [...grouped.values()];
}

const families = new Map<string, string>();
for (const [family, ...ids] of [
  ["multipleDeclarations", "VLG-ST-007", "10157-A-1-7"],
  ["sequentialBlocking", "VLG-SY-001", "10157-R-10-4"],
  ["combinationalNonblocking", "VLG-SY-002", "10157-R-10-3"],
  ["sensitivity", "VHD-SY-002", "9765-4.3-a"],
  ["multiDriver", "VHD-SY-004", "9765-4.6-f"],
  ["initial", "VLG-SY-003", "10157-R-13-2"],
  ["lineWidth", "VLG-ST-001", "VHD-ST-001", "10157-A-1-4", "9765-4.14-d"],
  ["fileHeader", "VLG-ST-004", "VHD-ST-004", "10157-A-1-1", "9765-4.13-a"],
  ["latch", "VHD-SY-003", "9765-4.2-f"],
]) for (const id of ids) families.set(id, family);

function widthRank(ruleId: string): number {
  if (ruleId === "9765-4.14-d") return 0;
  if (ruleId === "10157-A-1-4") return 1;
  return 2;
}

function severityRank(severity: string): number {
  return severity === "error" ? 0 : severity === "warning" ? 1 : 2;
}
