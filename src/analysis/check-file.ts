import { analyzeFileFacts } from "./facts";
import { deduplicateDiagnostics } from "./diagnostics";
import { runGeneralRules, type RuleDiagnostic } from "./general-rules";
import { runGjb10157Rules, runGjb9765Rules } from "./gjb-rules";

export function checkFile(file: string, content: string) {
  const facts = analyzeFileFacts(file, content);
  const standard = facts.language === "vhdl" ? runGjb9765Rules : runGjb10157Rules;
  const diagnostics = deduplicateDiagnostics(runGeneralRules(facts, true).concat(standard(facts)));
  return { facts, diagnostics };
}

export function analysisFailure(file: string, error: unknown): RuleDiagnostic {
  return { file, line: 1, column: 1, severity: "error", ruleId: "ANALYSIS-FAILED", source: "builtin", category: "analysis", message: `内置分析失败：${error instanceof Error ? error.message : String(error)}` };
}
