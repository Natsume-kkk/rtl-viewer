import type { SyntaxCheckResult, SyntaxDiagnostic, SyntaxProgress } from "../ipc";
import type { RuleDiagnostic } from "../analysis/general-rules";
import { diagnosticDisplayMessage, diagnosticGroupMessage, diagnosticHoverMessage, isVerilatorExitSummary } from "../app/diagnostic-display";
import { setIcon, type IconName } from "./icons";

interface ProblemPanelCallbacks {
  sourceMarkersVisible: boolean;
  onSourceMarkersChange(visible: boolean): void;
  onConfigure(): void;
  onCancel(): void;
  onScopeChange(scope: "top" | "project"): void;
  onExport(format: "html" | "csv"): void;
  onOpen(diagnostic: SyntaxDiagnostic): void;
  onClose(): void;
  onIndicator?(indicator: ProblemIndicator): void;
}

export interface ProblemIndicator {
  running: boolean;
  errors: number;
  warnings: number;
  infos: number;
  stale: boolean;
  failed: boolean;
}

export interface ProblemDisplayFilter {
  severity?: "error" | "warning" | "info";
  file?: string;
}

type Diagnostic = SyntaxDiagnostic | RuleDiagnostic;
type ProblemRows = (diagnostic: Diagnostic) => HTMLButtonElement;
type ProblemGroupElement = HTMLDetailsElement & {
  fileLabels?: ReadonlyMap<string, string>;
  update(title: string, items: Diagnostic[], rows: ProblemRows, onJump?: () => void, labelChanged?: boolean): void;
  dispose(): void;
};

const SEVERITIES = ["error", "warning", "info"] as const;
const SOURCES = ["external", "general", "gjb10157", "gjb9765"] as const;
const SEVERITY_LABELS: Record<string, string> = { error: "错误", warning: "警告", info: "提示" };
const SOURCE_LABELS: Record<string, string> = { external: "外部工具", general: "通用规则", gjb10157: "GJB 10157", gjb9765: "GJB 9765" };
const STATUS_LABELS: Record<string, string> = { completed: "已完成", cancelled: "已取消", timed_out: "超时", failed: "失败" };

export class ProblemPanel {
  private result?: SyntaxCheckResult;
  private builtin: RuleDiagnostic[] = [];
  private builtinAnalyzed = false;
  private builtinRunning = false;
  private running = false;
  private cancelling = false;
  private stale = false;
  private progress?: SyntaxProgress;
  private error = "";
  private readonly severities = new Set<string>(SEVERITIES);
  private readonly sources = new Set<string>(SOURCES);
  private file = "all";
  private query = "";
  private filterTimer: number | undefined;
  private fileOptionsSignature?: string;
  private fileOptionsFor?: Diagnostic[];
  private readonly summary: HTMLElement;
  private readonly backends: HTMLElement;
  private readonly list: HTMLElement;
  private readonly fileFilter: HTMLSelectElement;
  private readonly queryFilter: HTMLInputElement;
  private readonly progressBar: HTMLProgressElement;
  private readonly cancelButton: HTMLButtonElement;
  private readonly exportButtons: HTMLButtonElement[] = [];
  private readonly scopeFilter: HTMLSelectElement;
  private readonly configureButton: HTMLButtonElement;
  private readonly focusButton: HTMLButtonElement;
  private readonly filterCount = document.createTextNode("");
  private readonly filterObserver?: ResizeObserver;
  private readonly groups = new Map<string, ProblemGroupElement>();
  private readonly groupDiagnostics = new Map<string, Diagnostic[]>();
  private labels = new Map<string, string>();
  private allCache?: {
    builtin: RuleDiagnostic[];
    external: SyntaxDiagnostic[] | undefined;
    diagnostics: Diagnostic[];
    counts: Record<"error" | "warning" | "info", number>;
    environment: number;
    needsConfiguration: boolean;
  };
  private filteredCache?: { all: Diagnostic[]; key: string; diagnostics: Diagnostic[] };
  private renderedAll?: Diagnostic[];
  private renderedFiltered?: Diagnostic[];
  private empty?: HTMLElement;

  constructor(private readonly root: HTMLElement, private callbacks: ProblemPanelCallbacks) {
    root.className = "problem-panel";
    const bar = document.createElement("div");
    bar.className = "problem-bar";
    this.cancelButton = button("取消", () => {
      this.cancelling = true;
      this.cancelButton.disabled = true;
      callbacks.onCancel();
    }, "cancel");
    this.cancelButton.className = "btn btn-ghost";
    this.cancelButton.disabled = true;
    this.scopeFilter = document.createElement("select");
    this.scopeFilter.className = "problem-scope";
    this.scopeFilter.setAttribute("aria-label", "检查范围");
    for (const [value, text] of [["top", "当前顶层"], ["project", "全部工程"]]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = text;
      this.scopeFilter.append(option);
    }
    this.scopeFilter.addEventListener("change", () => callbacks.onScopeChange(this.scopeFilter.value === "project" ? "project" : "top"));
    const filters = document.createElement("div");
    filters.className = "problem-filters";
    filters.id = "problem-filters";
    const filterToggle = button("筛选", () => setFiltersVisible(filters.hidden), "filter");
    filterToggle.className = "btn btn-ghost";
    filterToggle.setAttribute("aria-controls", filters.id);
    filterToggle.append(this.filterCount);
    this.focusButton = button("仅看错误和警告", () => {
      const focused = this.severities.size !== SEVERITIES.length;
      this.severities.clear();
      for (const severity of focused ? SEVERITIES : ["error", "warning"] as const) this.severities.add(severity);
      this.syncFilterControls();
      this.renderResults();
    }, "filter");
    this.focusButton.className = "btn btn-ghost";
    let sourceMarkersVisible = callbacks.sourceMarkersVisible;
    const sourceMarkers = button("源码标记", () => {
      sourceMarkersVisible = !sourceMarkersVisible;
      sourceMarkers.setAttribute("aria-pressed", String(sourceMarkersVisible));
      callbacks.onSourceMarkersChange(sourceMarkersVisible);
    }, "check");
    sourceMarkers.className = "btn btn-ghost";
    sourceMarkers.title = "显示编辑器中的诊断波浪线与提示";
    sourceMarkers.setAttribute("aria-pressed", String(sourceMarkersVisible));
    this.configureButton = button("修复环境", callbacks.onConfigure, "settings");
    this.configureButton.className = "btn btn-ghost";
    this.configureButton.hidden = true;
    this.configureButton.title = "处理自动检查遇到的顶层、include 或 library 依赖问题";
    for (const format of ["html", "csv"] as const) {
      const exportButton = button(`导出 ${format.toUpperCase()}`, () => callbacks.onExport(format), "export");
      exportButton.className = "btn btn-ghost";
      exportButton.disabled = true;
      this.exportButtons.push(exportButton);
    }
    const close = button("", callbacks.onClose);
    close.className = "icon-button";
    close.title = "收起问题";
    close.setAttribute("aria-label", "收起问题");
    setIcon(close, "close");
    bar.append(this.cancelButton, this.scopeFilter, this.focusButton, filterToggle, sourceMarkers, this.configureButton, ...this.exportButtons, close);

    filters.append(filterGroup("程度", SEVERITIES, SEVERITY_LABELS, this.severities, () => this.renderResults()));
    const sourceFilters = document.createElement("details");
    sourceFilters.className = "problem-advanced-filters";
    const sourceTitle = document.createElement("summary");
    sourceTitle.textContent = "来源筛选";
    sourceFilters.append(sourceTitle, filterGroup("来源", SOURCES, SOURCE_LABELS, this.sources, () => this.renderResults()));
    filters.append(sourceFilters);
    this.fileFilter = document.createElement("select");
    this.fileFilter.setAttribute("aria-label", "文件筛选");
    this.fileFilter.addEventListener("change", () => {
      this.file = this.fileFilter.value;
      this.renderResults();
    });
    this.queryFilter = document.createElement("input");
    this.queryFilter.type = "search";
    this.queryFilter.placeholder = "搜索规则或诊断";
    this.queryFilter.setAttribute("aria-label", "搜索规则或诊断");
    this.queryFilter.addEventListener("input", () => {
      this.query = this.queryFilter.value.trim().toLowerCase();
      window.clearTimeout(this.filterTimer);
      this.filterTimer = window.setTimeout(() => this.renderResults(), 200);
    });
    this.queryFilter.addEventListener("keydown", event => {
      if (event.key === "Enter") this.renderResults();
    });
    const clear = button("清除筛选", () => this.clearFilters(), "filter-clear");
    clear.className = "btn btn-ghost btn-inline problem-clear-filter";
    filters.append(this.fileFilter, this.queryFilter, clear);

    const setFiltersVisible = (visible: boolean) => {
      if (!visible && filters.contains(document.activeElement)) filterToggle.focus();
      filters.hidden = !visible;
      filterToggle.setAttribute("aria-expanded", String(visible));
    };
    filterToggle.setAttribute("aria-expanded", "true");
    this.summary = document.createElement("div");
    this.summary.className = "problem-summary";
    this.summary.setAttribute("role", "status");
    this.backends = document.createElement("div");
    this.backends.className = "problem-backends";
    this.list = document.createElement("div");
    this.list.className = "problem-list";
    this.progressBar = document.createElement("progress");
    this.progressBar.className = "problem-progress";
    this.progressBar.hidden = true;
    this.progressBar.setAttribute("aria-label", "后台检查进度");
    root.append(bar, this.progressBar, filters, this.summary, this.backends, this.list);
    if (typeof ResizeObserver !== "undefined") {
      let compact: boolean | undefined;
      this.filterObserver = new ResizeObserver(([entry]) => {
        const width = entry.contentRect.width;
        if (width === 0 || compact === (width <= 820)) return;
        compact = width <= 820;
        setFiltersVisible(!compact);
      });
      this.filterObserver.observe(root);
    }
    this.renderResults();
  }

  dispose(): void {
    this.filterObserver?.disconnect();
    window.clearTimeout(this.filterTimer);
    for (const group of this.groups.values()) group.dispose();
  }

  start(): void {
    this.running = true;
    this.cancelling = false;
    this.error = "";
    this.progress = undefined;
    this.renderResults();
  }

  update(progress: SyntaxProgress): void {
    this.progress = progress;
    this.renderSummary();
  }

  finish(result: SyntaxCheckResult, stale = false): void {
    this.result = result;
    this.stale = stale;
    this.running = false;
    this.cancelling = false;
    this.progress = undefined;
    this.error = "";
    this.renderResults();
  }

  setBuiltins(diagnostics: RuleDiagnostic[], analyzed = true, running = false): void {
    if (this.builtin === diagnostics && this.builtinAnalyzed === analyzed && this.builtinRunning === running) return;
    this.builtin = diagnostics;
    this.builtinAnalyzed = analyzed;
    this.builtinRunning = running;
    this.renderResults();
  }

  get builtinDiagnostics(): RuleDiagnostic[] { return this.builtin; }
  get hasResults(): boolean { return !!this.result || this.builtinAnalyzed; }
  get indicator(): ProblemIndicator {
    const counts = this.diagnosticsData().counts;
    return {
      running: this.running || this.builtinRunning,
      errors: counts.error,
      warnings: counts.warning,
      infos: counts.info,
      stale: this.stale,
      failed: !!this.error || !!this.result?.backends.some(backend => backend.status === "failed" || backend.status === "timed_out"),
    };
  }

  fail(error: unknown): void {
    this.running = false;
    this.cancelling = false;
    this.progress = undefined;
    this.error = String(error);
    this.stale = !!this.result;
    this.renderResults();
  }

  markStale(): void {
    if (!this.result || this.stale) return;
    this.stale = true;
    this.renderSummary();
    if (this.empty) this.empty.textContent = this.emptyMessage(this.allDiagnostics().length);
  }

  get isStale(): boolean { return this.stale; }
  get failureMessage(): string { return this.error; }

  setScope(scope: "top" | "project", topName?: string): void {
    this.scopeFilter.value = scope;
    this.scopeFilter.title = scope === "top" ? `只分析当前顶层${topName ? `：${topName}` : ""}` : "分析全部工程文件";
  }

  refresh(): void {
    this.renderResults();
  }

  setDisplayFilter(filter: ProblemDisplayFilter): void {
    this.severities.clear();
    for (const severity of filter.severity ? [filter.severity] : SEVERITIES) this.severities.add(severity);
    for (const source of SOURCES) this.sources.add(source);
    this.file = filter.file ?? "all";
    this.query = "";
    this.queryFilter.value = "";
    this.syncFilterControls();
    this.renderResults();
  }

  clearFilters(): void {
    for (const severity of SEVERITIES) this.severities.add(severity);
    for (const source of SOURCES) this.sources.add(source);
    this.file = "all";
    this.query = "";
    this.queryFilter.value = "";
    this.syncFilterControls();
    this.renderResults();
  }

  clear(): void {
    this.result = undefined;
    this.builtin = [];
    this.builtinAnalyzed = false;
    this.builtinRunning = false;
    this.running = false;
    this.cancelling = false;
    this.stale = false;
    this.progress = undefined;
    this.error = "";
    this.fileOptionsSignature = undefined;
    this.fileOptionsFor = undefined;
    for (const group of this.groups.values()) group.dispose();
    this.groups.clear();
    this.groupDiagnostics.clear();
    this.allCache = undefined;
    this.filteredCache = undefined;
    this.renderedAll = undefined;
    this.renderedFiltered = undefined;
    this.empty?.remove();
    this.empty = undefined;
    this.clearFilters();
  }

  private syncFilterControls(): void {
    for (const input of document.querySelectorAll<HTMLInputElement>("input[data-problem-severity]")) {
      input.checked = this.severities.has(input.dataset.problemSeverity!);
    }
    for (const input of document.querySelectorAll<HTMLInputElement>("input[data-problem-source]")) {
      input.checked = this.sources.has(input.dataset.problemSource!);
    }
    this.fileFilter.value = this.file;
  }

  private renderSummary(): void {
    this.callbacks.onIndicator?.(this.indicator);
    if (this.root.hidden) return;
    this.summary.removeAttribute("title");
    this.cancelButton.hidden = !this.running;
    this.cancelButton.disabled = !this.running || this.cancelling;
    this.cancelButton.textContent = this.cancelling ? "正在取消…" : "取消";
    this.progressBar.hidden = !this.running;
    this.exportButtons.forEach(button => { button.disabled = !this.hasResults || this.running || this.builtinRunning; });
    this.focusButton.textContent = this.severities.size === SEVERITIES.length ? "仅看错误和警告" : "查看全部问题";
    this.focusButton.setAttribute("aria-pressed", String(this.severities.size !== SEVERITIES.length));
    if (this.running) {
      const current = this.progress;
      const stage = current?.stage === "ghdl" ? "GHDL" : "Verilator";
      const location = current?.file ? ` · ${fileName(current.file)}` : "";
      if (current?.total) {
        this.progressBar.max = current.total;
        this.progressBar.value = current.completed;
      } else {
        this.progressBar.removeAttribute("value");
      }
      this.summary.textContent = current
        ? `后台检查 · ${stage} ${current.completed}/${current.total}${location}${this.result ? " · 下方为上次结果" : ""}`
        : `后台检查准备中…${this.result ? " · 下方为上次结果" : ""}`;
      return;
    }
    if (this.error) {
      this.summary.textContent = /backend unavailable/i.test(this.error) ? "检查失败：后端不可用" : "检查失败：请悬停查看原始错误";
      this.summary.title = `原始错误：${this.error}`;
      return;
    }
    if (!this.hasResults) {
      this.summary.textContent = "工程载入后自动执行全部检查；编辑停顿后自动复查。";
      return;
    }
    if (this.builtinRunning) {
      this.summary.textContent = "内置分析进行中，完成后可导出报告。";
      return;
    }
    const data = this.diagnosticsData();
    const all = data.diagnostics;
    const filtered = this.filteredDiagnostics();
    const status = this.result?.cancelled ? "已取消，结果可能不完整"
      : this.result?.backends.some(backend => backend.status === "failed" || backend.status === "timed_out") ? `外部检查未完成 · 已检查 ${this.result.checkedFiles} 个文件`
        : this.result ? `已检查 ${this.result.checkedFiles} 个文件` : "内置分析";
    const environmentText = data.environment ? ` · ${data.environment} 分析环境` : "";
    const stale = this.stale ? this.result?.cancelled ? " · 外部结果为上次快照" : " · 外部结果为上次快照，等待自动复查" : "";
    this.summary.textContent = `${status} · ${data.counts.error} 错误 · ${data.counts.warning} 警告 · ${data.counts.info} 提示${environmentText} · 显示 ${filtered.length}/${all.length} 条${this.result?.omittedDiagnostics ? ` · 另有 ${this.result.omittedDiagnostics} 条外部诊断已省略` : ""}${stale}`;
  }

  private renderResults(): void {
    window.clearTimeout(this.filterTimer);
    this.filterTimer = undefined;
    if (this.root.hidden) { this.callbacks.onIndicator?.(this.indicator); return; }
    this.renderFileOptions();
    const categories = [this.severities.size < SEVERITIES.length, this.sources.size < SOURCES.length, this.file !== "all", !!this.query];
    const count = categories.filter(Boolean).length;
    this.filterCount.data = count ? `（${count}）` : "";
    this.renderSummary();
    this.backends.textContent = "";
    const builtinStatus = document.createElement("span");
    builtinStatus.textContent = this.builtinRunning ? "内置分析 · 进行中" : this.builtin.some(item => item.ruleId === "ANALYSIS-FAILED") ? "内置分析 · 部分文件失败" : this.builtinAnalyzed ? "内置分析 · 已更新到当前源码" : "内置分析 · 等待分析";
    this.backends.append(builtinStatus);
    for (const backend of this.result?.backends ?? []) {
      const item = document.createElement("span");
      item.textContent = `${backendLabel(backend.name, backend.version)} · ${STATUS_LABELS[backend.status] ?? backend.status}`;
      item.title = backend.version;
      this.backends.append(item);
    }
    const data = this.diagnosticsData();
    const all = data.diagnostics;
    this.configureButton.hidden = !data.needsConfiguration;
    const filtered = this.filteredDiagnostics();
    if (all === this.renderedAll && filtered === this.renderedFiltered) {
      if (this.empty) this.empty.textContent = this.emptyMessage(all.length);
      return;
    }
    this.renderedAll = all;
    this.renderedFiltered = filtered;
    const scrollTop = this.list.scrollTop;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusKey = active?.dataset.diagnosticKey;
    const focusGroup = active?.closest("details")?.getAttribute("data-group-key");
    this.empty?.remove();
    this.empty = undefined;
    if (!filtered.length) {
      for (const group of this.groups.values()) group.dispose();
      this.groups.clear();
      this.groupDiagnostics.clear();
      this.empty = document.createElement("p");
      this.empty.className = "problem-empty";
      this.empty.textContent = this.emptyMessage(all.length);
      this.list.append(this.empty);
      return;
    }
    const nextGroups = new Map<string, Diagnostic[]>();
    const stubs: Diagnostic[] = [];
    for (const diagnostic of filtered) {
      if (isStubHint(diagnostic)) {
        stubs.push(diagnostic);
        continue;
      }
      const key = `${isEnvironmentDiagnostic(diagnostic) ? "environment" : diagnostic.severity}|${diagnostic.file}|${diagnostic.ruleId}`;
      const group = nextGroups.get(key) ?? [];
      group.push(diagnostic);
      nextGroups.set(key, group);
    }
    const nextKeys = new Set(nextGroups.keys());
    if (stubs.length) nextKeys.add("stubs");
    for (const [key, group] of this.groups) {
      if (!nextKeys.has(key)) {
        group.dispose();
        this.groups.delete(key);
        this.groupDiagnostics.delete(key);
      }
    }
    const ordered = [...nextGroups.entries()].sort((left, right) => {
      const leftRank = isEnvironmentDiagnostic(left[1][0]) ? 2 : severityRank(left[1][0].severity);
      const rightRank = isEnvironmentDiagnostic(right[1][0]) ? 2 : severityRank(right[1][0].severity);
      return leftRank - rightRank || left[0].localeCompare(right[0]);
    });
    let position = 0;
    for (const [key, diagnostics] of ordered) {
      const first = diagnostics[0];
      const environment = isEnvironmentDiagnostic(first);
      const severity = environment ? "environment" : first.severity;
      const type = environment ? "分析环境" : SEVERITY_LABELS[severity] ?? severity;
      const title = `${type} · ${this.labels.get(first.file) ?? "工程级"} · ${diagnosticGroupMessage(diagnostics)} · ${diagnostics.length} 条`;
      const detail = `${diagnostics.length > 1 ? "首条诊断：" : ""}${diagnosticHoverMessage(first)}`;
      const group = this.syncGroup(key, `problem-${severity}-group`, title, `${first.file}\n${first.ruleId}: ${detail}`, diagnostics, item => this.createRow(item), first.file ? () => this.callbacks.onOpen(first) : undefined);
      this.placeGroup(group, position++);
    }
    if (stubs.length) {
      const group = this.syncGroup("stubs", "problem-stub-group", `黑盒／生成文件提示 · ${stubs.length} 条`, "黑盒或生成文件产生的提示", stubs, item => this.createRow(item));
      this.placeGroup(group, position);
    }
    this.list.scrollTop = scrollTop;
    if (focusKey) {
      for (const group of this.groups.values()) {
        const row = [...group.querySelectorAll<HTMLElement>(".problem-row")].find(item => item.dataset.diagnosticKey === focusKey);
        if (row) {
          row.focus();
          break;
        }
      }
    } else if (focusGroup) {
      const group = this.groups.get(focusGroup);
      if (active?.classList.contains("problem-group-jump")) group?.querySelector<HTMLButtonElement>(".problem-group-jump")?.focus();
      else group?.querySelector("summary")?.focus();
    }
  }

  private emptyMessage(total: number): string {
    if (total) return "当前筛选条件下没有匹配诊断，可清除筛选查看全部结果。";
    if (this.running || this.builtinRunning) return "检查进行中，当前没有可显示的诊断。";
    if (this.result?.cancelled) return "检查已取消，当前没有可显示的诊断。";
    if (this.indicator.failed) return "检查未完成，当前没有可显示的诊断。";
    if (this.stale) return "上次结果没有诊断，等待复查。";
    return this.hasResults ? "本次检查未发现问题；不包含综合、实现、时序分析和完整跨时钟域验证。" : "尚未产生诊断。";
  }

  private syncGroup(key: string, className: string, title: string, tooltip: string, diagnostics: Diagnostic[], rows: ProblemRows, onJump?: () => void): ProblemGroupElement {
    let group = this.groups.get(key);
    const previous = this.groupDiagnostics.get(key);
    this.groupDiagnostics.set(key, diagnostics);
    const previousLabels = group?.fileLabels;
    const labelChanged = previousLabels !== undefined && previousLabels !== this.labels && diagnostics.some(item => previousLabels.get(item.file) !== this.labels.get(item.file));
    if (!group) {
      group = diagnosticGroup(className, title, diagnostics, rows, onJump);
      group.dataset.groupKey = key;
      this.groups.set(key, group);
    }
    group.fileLabels = this.labels;
    if (previous && !labelChanged && sameDiagnostics(previous, diagnostics)) return group;
    group.title = tooltip;
    group.update(title, diagnostics, rows, onJump, labelChanged);
    return group;
  }

  private placeGroup(group: ProblemGroupElement, position: number): void {
    const current = this.list.children[position];
    if (current !== group) this.list.insertBefore(group, current ?? null);
  }

  private createRow(diagnostic: Diagnostic): HTMLButtonElement {
    const stub = isStubDiagnostic(diagnostic);
    const row = document.createElement("button");
    row.className = `problem-row problem-${diagnostic.severity}`;
    row.dataset.diagnosticKey = `${diagnostic.file}|${diagnostic.line}|${diagnostic.column}|${diagnostic.ruleId}`;
    row.disabled = !diagnostic.file || stub;
    const displayMessage = diagnosticDisplayMessage(diagnostic);
    const hoverMessage = diagnosticHoverMessage(diagnostic);
    row.title = diagnostic.file ? `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}\n${diagnostic.ruleId}: ${hoverMessage}` : hoverMessage;
    const severity = document.createElement("span");
    severity.className = "problem-severity";
    severity.textContent = SEVERITY_LABELS[diagnostic.severity] ?? diagnostic.severity;
    const source = document.createElement("span");
    source.className = "problem-source";
    source.textContent = diagnostic.source === "ghdl" ? "GHDL" : diagnostic.source === "verilator" ? "Verilator" : diagnostic.source === "builtin" && "category" in diagnostic && diagnostic.category === "gjb10157" ? "10157" : diagnostic.source === "builtin" && "category" in diagnostic && diagnostic.category === "gjb9765" ? "9765" : diagnostic.source === "builtin" ? "通用" : "应用";
    const location = document.createElement("span");
    location.className = "problem-location";
    const locationLabel = this.labels.get(diagnostic.file) ?? fileName(diagnostic.file);
    location.textContent = stub ? `黑盒 ${locationLabel}:${diagnostic.line}:${diagnostic.column}` : diagnostic.file ? `${locationLabel}:${diagnostic.line}:${diagnostic.column}` : "工程级";
    const message = document.createElement("span");
    message.className = "problem-message";
    message.textContent = `${diagnostic.ruleId} · ${displayMessage}`;
    row.append(severity, source, location, message);
    if (diagnostic.file && !stub) row.addEventListener("click", () => this.callbacks.onOpen(diagnostic));
    return row;
  }

  private renderFileOptions(): void {
    const diagnostics = this.allDiagnostics();
    if (diagnostics === this.fileOptionsFor) return;
    this.fileOptionsFor = diagnostics;
    const files = [...new Set(diagnostics.map(item => item.file).filter(Boolean))].sort();
    const signature = files.join("\0");
    if (signature === this.fileOptionsSignature) return;
    this.fileOptionsSignature = signature;
    this.fileFilter.textContent = "";
    const all = document.createElement("option");
    all.value = "all";
    all.textContent = "全部文件";
    this.fileFilter.append(all);
    this.labels = fileLabels(files);
    for (const file of files) {
      const option = document.createElement("option");
      option.value = file;
      option.textContent = `${isStubPath(file) ? "黑盒 " : ""}${this.labels.get(file) ?? fileName(file)}`;
      this.fileFilter.append(option);
    }
    if (this.file !== "all" && !files.includes(this.file)) this.file = "all";
    this.fileFilter.value = this.file;
  }

  private filteredDiagnostics(): Diagnostic[] {
    const all = this.allDiagnostics();
    const key = `${SEVERITIES.filter(item => this.severities.has(item)).join(",")}|${SOURCES.filter(item => this.sources.has(item)).join(",")}|${this.file}|${this.query}`;
    if (this.filteredCache?.all === all && this.filteredCache.key === key) return this.filteredCache.diagnostics;
    const diagnostics = all.filter(diagnostic => {
      if (!this.severities.has(diagnostic.severity)) return false;
      if (!this.sources.has(sourceGroup(diagnostic)) && !(diagnostic.source === "builtin" && diagnostic.relatedRuleIds?.some(id =>
        this.sources.has(id.startsWith("10157-") ? "gjb10157" : id.startsWith("9765-") ? "gjb9765" : "general")))) return false;
      if (this.file !== "all" && diagnostic.file !== this.file) return false;
      if (this.query && !`${diagnostic.ruleId}\n${diagnosticDisplayMessage(diagnostic)}\n${diagnostic.message}\n${diagnostic.file}`.toLowerCase().includes(this.query)) return false;
      return true;
    });
    this.filteredCache = { all, key, diagnostics };
    return diagnostics;
  }

  private allDiagnostics(): Diagnostic[] {
    return this.diagnosticsData().diagnostics;
  }

  private diagnosticsData(): NonNullable<ProblemPanel["allCache"]> {
    const external = this.result?.diagnostics;
    if (this.allCache?.builtin === this.builtin && this.allCache.external === external) return this.allCache;
    const diagnostics = [...this.builtin, ...external ?? []].filter(diagnostic => !isVerilatorExitSummary(diagnostic));
    this.allCache = {
      builtin: this.builtin,
      external,
      diagnostics,
      counts: severityCounts(diagnostics),
      environment: diagnostics.filter(isEnvironmentDiagnostic).length,
      needsConfiguration: diagnostics.some(needsConfiguration),
    };
    return this.allCache;
  }
}

function sameDiagnostics(previous: Diagnostic[], next: Diagnostic[]): boolean {
  return previous.length === next.length && previous.every((diagnostic, index) => diagnostic === next[index]);
}

function needsConfiguration(diagnostic: Diagnostic): boolean {
  return /cannot find file containing|include file.*not found|cannot open.*include|cannot find.*(?:library|package)|unit\s+"[^"]+"\s+not found in library|top[- ]level module|TOPLEVEL|CANNOTOPEN|INCLUDE/i.test(diagnostic.message);
}

function isEnvironmentDiagnostic(diagnostic: Diagnostic): boolean {
  return isStubDiagnostic(diagnostic) || diagnostic.ruleId === "VERILATOR-MODDUP" || diagnostic.ruleId === "VERILATOR-MODMISSING" || needsConfiguration(diagnostic);
}

function diagnosticFingerprint(diagnostic: Diagnostic): string {
  const syntaxKind = "syntaxKind" in diagnostic ? diagnostic.syntaxKind ?? "" : "";
  return `${diagnostic.file}|${diagnostic.line}|${diagnostic.column}|${diagnostic.severity}|${diagnostic.ruleId}|${diagnostic.message}|${syntaxKind}`;
}

function sourceGroup(diagnostic: Diagnostic): string {
  if (diagnostic.source !== "builtin" || !("category" in diagnostic)) return "external";
  return diagnostic.category === "gjb10157" || diagnostic.category === "gjb9765" ? diagnostic.category : "general";
}

function backendLabel(name: string, version: string): string {
  const match = (name === "ghdl" ? /GHDL\s+(\d+\.\d+\.\d+)/i.exec(version) : /Verilator\s+(\d+\.\d+)/i.exec(version)) ?? /(\d+\.\d+(?:\.\d+)?)/.exec(version);
  return `${name === "ghdl" ? "GHDL" : "Verilator"}${match ? ` ${match[1]}` : ""}`;
}

function severityCounts(diagnostics: Diagnostic[]): Record<"error" | "warning" | "info", number> {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "error") counts.error++;
    else if (diagnostic.severity === "warning") counts.warning++;
    else counts.info++;
  }
  return counts;
}

function severityRank(severity: string): number {
  return severity === "error" ? 0 : severity === "warning" ? 1 : 2;
}

function isStubPath(file: string): boolean {
  return /[\\/](?:verilator|ghdl)[\\/]stubs[\\/]/i.test(file);
}

function isStubDiagnostic(diagnostic: Diagnostic): boolean {
  return isStubPath(diagnostic.file);
}

function isStubHint(diagnostic: Diagnostic): boolean {
  return diagnostic.severity !== "error" && isStubDiagnostic(diagnostic);
}

function fileName(file: string): string {
  return file.split(/[\\/]/).pop() ?? file;
}

function fileLabels(files: string[]): Map<string, string> {
  const labels = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const base = fileName(file);
    labels.set(file, base);
    const key = base.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(file);
    else groups.set(key, [file]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const counts = new Map<string, number>();
    const suffixes = group.map(file => {
      const dirs = file.split(/[\\/]/).slice(0, -1);
      const suffixes: string[] = [];
      for (let i = dirs.length - 1; i >= 0; i--) {
        const suffix = dirs.slice(i).join("/");
        suffixes.push(suffix);
        const key = suffix.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return suffixes;
    });
    group.forEach((file, index) => {
      const suffix = suffixes[index].find(part => counts.get(part.toLowerCase()) === 1) ?? suffixes[index].at(-1);
      if (suffix) labels.set(file, `${fileName(file)} (${suffix})`);
    });
  }
  return labels;
}

function diagnosticGroup(className: string, title: string, items: Diagnostic[], rows: ProblemRows, onJump?: () => void): ProblemGroupElement {
  const details = document.createElement("details") as ProblemGroupElement;
  details.className = `problem-group ${className}`;
  const summary = document.createElement("summary");
  const glyph = document.createElement("span");
  setIcon(glyph, "chevron-right");
  const titleElement = document.createElement("span");
  titleElement.className = "problem-group-title";
  titleElement.textContent = title;
  summary.append(glyph, titleElement);
  let jump: HTMLButtonElement | undefined;
  let rowFactory = rows;
  let diagnostics = items;
  let loaded = false;
  let offset = 0;
  let loadMore: HTMLButtonElement | undefined;
  let observer: IntersectionObserver | undefined;

  const syncLoadMore = () => {
    loadMore?.remove();
    observer?.disconnect();
    const remaining = diagnostics.length - offset;
    if (!remaining) {
      loadMore = undefined;
      return;
    }
    loadMore = button(`继续加载（剩余 ${remaining} 条）`, () => appendBatch(), "chevron-down");
    loadMore.className = "problem-empty problem-load-more";
    details.append(loadMore);
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) appendBatch();
      }, { root: details.parentElement, rootMargin: "240px" });
      observer.observe(loadMore);
    }
  };

  const appendBatch = (limit = 500) => {
    const end = Math.min(offset + limit, diagnostics.length);
    while (offset < end) {
      details.insertBefore(rowFactory(diagnostics[offset]), loadMore ?? null);
      offset++;
    }
    syncLoadMore();
  };

  const updateRows = (nextItems: Diagnostic[], labelChanged: boolean) => {
    const previousItems = diagnostics;
    const loadedRows = Math.min(offset, nextItems.length);
    let loadedItemsUnchanged = !labelChanged && loadedRows === offset;
    for (let index = 0; loadedItemsUnchanged && index < loadedRows; index++) loadedItemsUnchanged = previousItems[index] === nextItems[index];
    if (loadedItemsUnchanged) {
      diagnostics = nextItems;
      syncLoadMore();
      return;
    }
    const previousRows = [...details.children].filter((child): child is HTMLButtonElement => child.classList.contains("problem-row"));
    const available = new Map<string, HTMLButtonElement[]>();
    for (const [index, row] of previousRows.entries()) {
      const key = diagnosticFingerprint(previousItems[index]);
      const matches = available.get(key) ?? [];
      matches.push(row);
      available.set(key, matches);
    }
    const desired: HTMLButtonElement[] = [];
    for (let index = 0; index < loadedRows; index++) {
      const item = nextItems[index];
      const row = (!labelChanged && available.get(diagnosticFingerprint(item))?.shift()) || rowFactory(item);
      desired.push(row);
    }
    const retained = new Set(desired);
    for (const row of previousRows) if (!retained.has(row)) row.remove();
    let reference = summary.nextSibling;
    for (const row of desired) {
      if (row === reference) reference = reference.nextSibling;
      else details.insertBefore(row, reference);
    }
    diagnostics = nextItems;
    offset = loadedRows;
    syncLoadMore();
  };

  details.update = (nextTitle, nextItems, nextRows, onJump, labelChanged = false) => {
    titleElement.textContent = nextTitle;
    rowFactory = nextRows;
    if (onJump) {
      if (!jump) {
        jump = document.createElement("button");
        jump.className = "icon-button problem-group-jump";
        jump.title = "定位到第一条诊断";
        jump.setAttribute("aria-label", jump.title);
        setIcon(jump, "jump-inst");
        summary.append(jump);
      }
      jump.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        onJump();
      };
    } else {
      jump?.remove();
      jump = undefined;
    }
    if (loaded) updateRows(nextItems, labelChanged);
    else diagnostics = nextItems;
  };
  details.dispose = () => {
    observer?.disconnect();
    details.remove();
  };
  details.addEventListener("toggle", () => {
    setIcon(glyph, details.open ? "chevron-down" : "chevron-right");
    if (details.open && !loaded) {
      loaded = true;
      appendBatch();
    }
  });
  details.append(summary);
  details.update(title, items, rows, onJump);
  return details;
}

function filterGroup(title: string, values: readonly string[], labels: Record<string, string>, selected: Set<string>, changed: () => void): HTMLElement {
  const fieldset = document.createElement("fieldset");
  fieldset.className = "problem-filter-group";
  const legend = document.createElement("legend");
  legend.textContent = title;
  fieldset.append(legend);
  const kind = title === "程度" ? "problem-severity" : "problem-source";
  for (const value of values) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = true;
    input.setAttribute(`data-${kind}`, value);
    input.addEventListener("change", () => {
      if (input.checked) selected.add(value);
      else selected.delete(value);
      changed();
    });
    label.append(input, document.createTextNode(labels[value]));
    fieldset.append(label);
  }
  return fieldset;
}

function button(label: string, action: () => void, icon?: IconName): HTMLButtonElement {
  const element = document.createElement("button");
  if (icon) {
    const glyph = document.createElement("span");
    setIcon(glyph, icon);
    element.append(glyph);
  }
  element.append(document.createTextNode(label));
  element.addEventListener("click", action);
  return element;
}
