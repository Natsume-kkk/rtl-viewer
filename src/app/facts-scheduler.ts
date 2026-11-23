import type { FileFacts } from "../analysis/facts";
import type { RuleDiagnostic } from "../analysis/general-rules";
import { analysisFailure } from "../analysis/check-file";
import { runProjectRules } from "../analysis/project-rules";

interface FactsInput {
  file: string;
  content: string;
}

interface FactsSchedulerContext {
  files(): FactsInput[];
  projectFiles?(): string[];
  priorityFile(): string | undefined;
  result(facts: FileFacts): void;
  progress(done: number, total: number): void;
  complete(cancelled: boolean): void;
}

interface FactsAnalysis {
  fingerprint: string;
  facts: FileFacts;
  diagnostics: RuleDiagnostic[];
}

type FactsAnalyzer = (file: string, content: string) => Promise<FactsAnalysis | null>;

interface PendingAnalysis {
  resolve(result: FactsAnalysis | null): void;
  reject(error: Error): void;
}

export function createFactsScheduler(context: FactsSchedulerContext, analyzer?: FactsAnalyzer) {
  const facts = new Map<string, FileFacts>();
  const diagnostics = new Map<string, RuleDiagnostic[]>();
  const failures = new Map<string, RuleDiagnostic>();
  const versions = new Map<string, string>();
  const pending = new Map<number, PendingAnalysis>();
  let projectDiagnostics: RuleDiagnostic[] = [];
  let worker: Worker | undefined;
  let serial = 0;
  let generation = 0;
  let running = false;
  let diagnosticsRevision = 0;
  let scopedFiles = new Set<string>();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshFiles = new Set<string>();

  function cancelScheduled(): void {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    refreshFiles.clear();
  }

  function schedule(file: string): void {
    refreshFiles.add(file);
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      const selected = new Set(refreshFiles);
      void start(selected);
    }, 400);
  }

  function prune(): void {
    if (!context.projectFiles) return;
    const current = new Set(context.projectFiles());
    for (const cache of [facts, diagnostics, failures, versions]) {
      for (const file of cache.keys()) if (!current.has(file)) cache.delete(file);
    }
  }

  function refreshProjectRules(): void {
    projectDiagnostics = runProjectRules([...facts.values()].filter(item => scopedFiles.has(item.file)));
  }

  function resetWorker(): void {
    worker?.terminate();
    worker = undefined;
    const error = new Error("分析已取消");
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function analyzeInWorker(file: string, content: string): Promise<FactsAnalysis | null> {
    if (!worker) {
      worker = new Worker(new URL("../analysis/facts-worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = event => {
        const response = event.data;
        const request = pending.get(response.id);
        if (!request) return;
        pending.delete(response.id);
        if ("error" in response) request.reject(new Error(response.error));
        else request.resolve(response.result);
      };
      worker.onerror = event => {
        const error = new Error(event.message || "事实分析 Worker 失败");
        for (const request of pending.values()) request.reject(error);
        pending.clear();
        worker?.terminate();
        worker = undefined;
      };
    }
    return new Promise<FactsAnalysis | null>((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
      worker!.postMessage({ id, file, content, knownFingerprint: versions.get(file) });
    });
  }

  const analyze = analyzer ?? analyzeInWorker;

  async function update(file: string, content: string, request: number): Promise<void> {
    try {
      const next = await analyze(file, content);
      if (generation !== request || !next || versions.get(file) === next.fingerprint) return;
      failures.delete(file);
      facts.set(file, next.facts);
      diagnostics.set(file, next.diagnostics);
      versions.set(file, next.fingerprint);
      context.result(next.facts);
    } catch (error) {
      if (generation !== request) return;
      facts.delete(file);
      diagnostics.delete(file);
      versions.delete(file);
      failures.set(file, analysisFailure(file, error));
    }
    diagnosticsRevision++;
  }

  async function start(selected?: ReadonlySet<string>): Promise<void> {
    const resume = running;
    cancelScheduled();
    const request = ++generation;
    resetWorker();
    prune();
    running = true;
    projectDiagnostics = [];
    diagnosticsRevision++;
    const priority = context.priorityFile();
    const allInputs = context.files();
    scopedFiles = new Set(allInputs.map(input => input.file));
    const inputs = selected && !resume ? allInputs.filter(input => selected.has(input.file)) : allInputs;
    context.progress(0, inputs.length);
    inputs.sort((a, b) => Number(b.file === priority) - Number(a.file === priority) || a.file.localeCompare(b.file));
    for (let index = 0; index < inputs.length; index++) {
      if (request !== generation) return;
      const input = inputs[index];
      await update(input.file, input.content, request);
      if (request !== generation) return;
      context.progress(index + 1, inputs.length);
    }
    if (request === generation) {
      running = false;
      refreshProjectRules();
      diagnosticsRevision++;
      context.complete(false);
    }
  }

  async function refresh(file: string, content: string): Promise<void> {
    scopedFiles.add(file);
    const resume = running;
    const request = ++generation;
    resetWorker();
    running = true;
    await update(file, content, request);
    if (request !== generation) return;
    running = false;
    if (resume) void start();
    else {
      refreshProjectRules();
      diagnosticsRevision++;
      context.complete(false);
    }
  }

  function cancel(): void {
    cancelScheduled();
    generation++;
    resetWorker();
    running = false;
    diagnosticsRevision++;
    context.complete(true);
  }

  function clear(): void {
    facts.clear();
    diagnostics.clear();
    failures.clear();
    versions.clear();
    scopedFiles.clear();
    projectDiagnostics = [];
    cancel();
  }

  return {
    start,
    schedule,
    refresh,
    cancel,
    clear,
    dispose: cancel,
    get: (file: string) => facts.get(file),
    values: () => [...facts.values()],
    diagnosticValues: () => [...diagnostics.values()].flat().concat(projectDiagnostics, [...failures.values()]),
    get running() { return running || refreshTimer !== undefined; },
    get diagnosticsRevision() { return diagnosticsRevision; },
  };
}
