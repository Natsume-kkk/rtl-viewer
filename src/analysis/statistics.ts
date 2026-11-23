import type { FileFacts } from "./facts";

export function lineTotals(facts: readonly FileFacts[]) {
  let codeLines = 0, commentLines = 0;
  for (const { statistics } of facts) {
    codeLines += statistics.codeLines;
    commentLines += statistics.commentOnlyLines + statistics.inlineCommentLines;
  }
  const denominator = codeLines + commentLines;
  return { codeLines, commentLines, commentPercent: denominator ? Math.round(100 * commentLines / denominator) : 0 };
}
