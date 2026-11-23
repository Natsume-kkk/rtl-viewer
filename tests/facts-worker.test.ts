import { expect, it, vi } from "vitest";
import * as checks from "../src/analysis/check-file";

it("Worker 命中内容摘要时跳过规则计算和事实回传，源码变化后重新检查", async () => {
  const scope = { postMessage: vi.fn(), onmessage: (_event: { data: object }) => {} };
  const check = vi.spyOn(checks, "checkFile");
  vi.stubGlobal("self", scope);
  try {
    await import("../src/analysis/facts-worker");
    const input = { id: 1, file: "demo.v", content: "module demo; endmodule" };
    scope.onmessage({ data: input });
    const knownFingerprint = scope.postMessage.mock.calls[0][0].result.fingerprint;
    scope.onmessage({ data: { ...input, id: 2, knownFingerprint } });
    expect(scope.postMessage).toHaveBeenLastCalledWith({ id: 2, result: null });
    expect(check).toHaveBeenCalledTimes(1);
    scope.onmessage({ data: { ...input, id: 3, knownFingerprint, content: input.content + "\n" } });
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    check.mockRestore();
    vi.unstubAllGlobals();
  }
});
