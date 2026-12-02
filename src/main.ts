import "./style.css";
import { ModuleIndex, type DefinitionPreference } from "./model";

// E2E 模式：先装 IPC mock 再初始化（invoke 在调用时才读取 __TAURI_INTERNALS__）
if (import.meta.env.DEV && new URLSearchParams(location.search).has("e2e")) {
  await import("./e2e-mock");
}
import { buildHierarchy, findInstancesOf } from "./model/hierarchy";
import type { Hierarchy, TreeNode, InstanceSite } from "./model/hierarchy";
import { extractOutline, breadcrumbAt, OUTLINE_KIND_LABELS } from "./model/outline";
import type { OutlineItem } from "./model/outline";
import { createProjectSearch } from "./app/project-search";
import { analyzeDefinitionChoices } from "./app/definition-choices";
import { parseFileDetail, scanStructure } from "./parser";
import type { ModuleInfo, IpInfo } from "./parser";
import { openFolderDialog, openFileDialog, pathExists, showInFolder, isDirectory, normalizePath, runSyntaxCheck, cancelSyntaxCheck, saveReportDialog, writeFile, type ScanIssue, type SyntaxCheckResult } from "./ipc";
import { ProblemPanel, type ProblemIndicator } from "./ui/problems";
import { syncProblemMarkers } from "./app/problem-markers";
import { syntaxReportHtml, syntaxReportCsv } from "./app/syntax-report";
import { registerAppShortcuts } from "./ui/shortcuts";
import { initMonaco, createEditor, monaco } from "./editor/monaco";
import { registerCompletionProviders } from "./editor/completion";
import { TabManager } from "./editor/tabs";
import { HierarchyTree } from "./ui/tree";
import { StatusBar } from "./ui/statusbar";
import { OutlineView } from "./ui/outline";
import { SearchPanel } from "./ui/search";
import { RecentMenu } from "./ui/recent";
import { appAlert, choiceDialog } from "./ui/dialog";
import { createNewFileControl, preferredNewFileType } from "./ui/new-file";
import { createEditorWorkspace } from "./app/editor-workspace";
import { openColumnEditor, registerColumnActions } from "./editor/column-editor";
import { registerEditorAction } from "./editor/actions";
import { attachWindowControls } from "./ui/window-controls";
import { initTheme } from "./ui/theme";
import { setIcon } from "./ui/icons";
import type { IconName } from "./ui/icons";
import { pathFromUri } from "./editor/file-path";
import { createSignalController } from "./app/signal-controller";
import { createModuleMetadataLoader } from "./app/module-metadata";
import { createProjectScanner } from "./app/project-scanner";
import { isGeneratedNetlist } from "./app/project-files";
import { loadSyntaxOptions, saveSyntaxOptions, configuredLibraries, configuredPath, validateSyntaxOptions } from "./app/syntax-options";
import { showSyntaxOptionsDialog } from "./ui/syntax-options";
import { createFactsScheduler } from "./app/facts-scheduler";
import { explainVerilatorSyntax } from "./app/diagnostic-display";
import { syntaxDependencyFiles } from "./app/syntax-order";
import { syntaxScope, topologyScope } from "./app/syntax-scope";
import { emptySelection, selectDesign, selectedText } from "./app/selected-design";
import { createStructureScanner } from "./app/structure-scanner";
import { createCoalescedRefresh } from "./app/coalesced-refresh";
import { StatsPanel } from "./ui/stats";
import { emptySyntaxCheckOptions } from "./ipc";
import { createExternalWatcher, type CachedFile } from "./app/watcher";
import { attachSidebarWidth } from "./ui/sidebar-width";
import { BottomPanels } from "./ui/bottom-panels";
import { attachToolbarOverflow } from "./ui/toolbar-overflow";
import { showCtxMenu } from "./ui/menu";
import { filePathKey, indexedFilePath } from "./file-path";
import type { FileVersion } from "./app/module-metadata";

/** 全局工程状态 */
const state = {
  folder: "",
  index: new ModuleIndex(),
  structures: new Map<string, ModuleInfo[]>(),
  contents: new Map<string, CachedFile>(),
  ips: [] as IpInfo[],
  /** 约束文件（.xdc/.sdc）路径列表，树底部「约束」分组 */
  constraints: [] as string[],
  topName: undefined as string | undefined,
  autoTop: undefined as string | undefined,
  definitionPreferences: new Map<string, DefinitionPreference>(),
};

const sidebarEl = document.getElementById("sidebar")!;
const editorContainer = document.getElementById("editor-container")!;
const statusbarEl = document.getElementById("statusbar")!;
attachSidebarWidth(sidebarEl, document.getElementById("splitter")!, document.querySelector<HTMLButtonElement>("#sidebar-toggle")!);

// 全局工具栏与侧栏容器只建一次，各组件渲染进对应容器。
function initSidebar(): { treeRoot: HTMLElement; searchRoot: HTMLElement; outlineRoot: HTMLElement } {
  const bar = document.getElementById("toolbar")!;
  setIcon(document.getElementById("project-icon")!, "folder");
  const action = (label: string, icon: IconName, run: () => void) => {
    const btn = document.createElement("button");
    btn.className = "btn btn-ghost";
    const glyph = document.createElement("span");
    setIcon(glyph, icon);
    btn.append(glyph, document.createTextNode(label));
    btn.addEventListener("click", run);
    return btn;
  };
  const openWrap = document.createElement("span");
  openWrap.className = "open-wrap";
  openWrap.id = "open-project-control";
  const openBtn = action("打开", "folder", () => {
    recentMenu.close();
    const rect = openBtn.getBoundingClientRect();
    showCtxMenu(rect.left, rect.bottom, [
      { label: "打开文件… (Ctrl+O)", action: () => void openSourceFile() },
      { label: "打开文件夹… (Ctrl+Alt+O)", action: () => void openProject() },
      { label: "最近工程… (Ctrl+Alt+R)", action: () => window.setTimeout(() => recentMenu.toggle(), 0) },
    ], openBtn);
  });
  openBtn.className = "btn btn-primary open-menu-button";
  openBtn.title = "打开文件、文件夹或最近工程";
  openBtn.setAttribute("aria-haspopup", "menu");
  openBtn.addEventListener("click", event => event.stopPropagation());
  const openArrow = document.createElement("span"); setIcon(openArrow, "chevron-down"); openBtn.append(openArrow);
  openWrap.append(openBtn);
  const newBtn = createNewFileControl(extension => activeGroup().tabs.newFile(extension, state.folder));
  const saveBtn = action("保存", "save", () => void activeGroup().tabs.save());
  saveBtn.title = "保存 (Ctrl+S)";
  const editBtn = action("编辑", "chevron-down", () => {
    const rect = editBtn.getBoundingClientRect();
    showCtxMenu(rect.left, rect.bottom, [
      { label: "列编辑 (Alt+C)", action: () => void openColumnEditor(activeGroup().editor) },
      { label: "另存为 (Ctrl+Alt+S)", action: () => void activeGroup().tabs.saveAs() },
      { label: "全部保存 (Ctrl+Shift+S)", action: () => void workspace.saveAll() },
    ], editBtn);
  });
  editBtn.setAttribute("aria-haspopup", "menu");
  editBtn.addEventListener("click", event => event.stopPropagation());
  const end = document.createElement("div");
  end.className = "toolbar-end";
  const searchBtn = action("搜索", "search", () => setSearchVisible(searchRoot.hidden));
  searchBtn.id = "search-action";
  searchBtn.title = "全工程搜索 (Ctrl+Shift+F)";
  searchBtn.setAttribute("aria-expanded", "false");
  const shortcut = document.createElement("span");
  shortcut.className = "shortcut";
  shortcut.textContent = "Ctrl Shift F";
  searchBtn.append(shortcut);
  const splitBtn = action("视图", "split", () => {
    const rect = splitBtn.getBoundingClientRect();
    workspace.showViewMenu(rect.left, rect.bottom);
  });
  splitBtn.id = "split-action";
  splitBtn.addEventListener("click", event => event.stopPropagation());
  splitBtn.title = "双视图与布局；Ctrl+Alt+V 克隆，F8 切换焦点";
  splitBtn.setAttribute("aria-haspopup", "menu");
  const flowBtn = action("信号链", "ports", toggleSignalFlow);
  flowBtn.id = "flow-action";
  flowBtn.title = "信号链分析";
  flowBtn.setAttribute("aria-expanded", "false");
  const statsBtn = action("统计", "stats", () => setStatsVisible(document.getElementById("stats-root")!.hidden));
  statsBtn.id = "stats-action";
  statsBtn.title = "工程代码、结构与检查统计";
  statsBtn.setAttribute("aria-expanded", "false");
  const problemBtn = action("问题", "check", () => setProblemsVisible(document.getElementById("problem-root")!.hidden));
  problemBtn.id = "problems-action";
  problemBtn.title = "查看自动检查问题与后台进度";
  problemBtn.setAttribute("aria-expanded", "false");
  const indicator = document.createElement("span");
  indicator.id = "problem-indicator";
  indicator.className = "problem-indicator";
  indicator.hidden = true;
  indicator.setAttribute("aria-hidden", "true");
  problemBtn.append(indicator);
  end.append(searchBtn, splitBtn, flowBtn, statsBtn, problemBtn);
  bar.append(openWrap, newBtn, saveBtn, editBtn, end);
  attachToolbarOverflow(bar, end, [
    { button: problemBtn, label: "问题" },
    { button: statsBtn, label: "统计" },
    { button: flowBtn, label: "信号链" },
    { button: searchBtn, label: "搜索 (Ctrl+Shift+F)" },
  ]);
  const progress = document.createElement("div");
  progress.id = "progress";
  progress.className = "progress";
  const searchRoot = document.getElementById("search-root")!;
  const treeRoot = document.createElement("div");
  treeRoot.id = "tree-root";
  const outlineRoot = document.createElement("div");
  outlineRoot.id = "outline-root";
  const foot = document.createElement("div");
  foot.id = "sidebar-foot";
  foot.textContent = "本地工程";
  sidebarEl.append(progress, treeRoot, outlineRoot, foot);
  return { treeRoot, searchRoot, outlineRoot };
}

const { treeRoot: treeRootEl, searchRoot: searchRootEl, outlineRoot: outlineRootEl } = initSidebar();

// Monaco 初始化（definition provider 通过函数引用最新索引）；editor2 为分屏第二组
initTheme();
const editor = initMonaco(editorContainer, (name) => state.index.resolve(name), fileContent);
const editor2 = createEditor(document.getElementById("editor-container-2")!);

// E2E 钩子：仅 ?e2e 模式暴露编辑器实例与拖放入口，供自动化验收驱动
if (import.meta.env.DEV && new URLSearchParams(location.search).has("e2e")) {
  const rtl: Record<string, unknown> = {
    monaco,
    debugDrop: (paths: string[]) => void handleDroppedPaths(paths),
    splitOther: () => void openInOtherGroup(),
  };
  Object.defineProperty(rtl, "editor", { get: () => activeGroup().editor });
  Object.defineProperty(rtl, "tabs", { get: () => activeGroup().tabs });
  (window as unknown as Record<string, unknown>).__rtl = rtl;
}

const statusbar = new StatusBar(statusbarEl, {
  onReopen: (enc) => void activeGroup().tabs.reopenWithEncoding(enc),
  onSetSaveEncoding: (enc) => activeGroup().tabs.setSaveEncoding(enc),
});
statusbar.attachEditor(editor, () => workspace.activeIndex === 0);
statusbar.attachEditor(editor2, () => workspace.activeIndex === 1);

const tree = new HierarchyTree(treeRootEl, {
  onOpen: (node) => void openTreeNode(node),
  onOpenInst: (node) => {
    if (node.instFile && node.instLine !== undefined) {
      selectTreeInstance(node);
      void navigateTo(node.instFile, node.instLine);
    }
  },
  onRevealFile: (path) => void showInFolder(path),
  onSelectTop: (name) => {
    state.topName = name;
    signalController.invalidate();
    if (runningSyntaxRequest) syntaxChangedWhileRunning = true;
    problemPanel.markStale();
    renderTree();
    factsDone = factsTotal = 0;
    refreshFactsViews();
    void factsScheduler.start();
    scheduleProjectSyntaxCheck();
  },
  onDefinitionChoices: node => analyzeDefinitionChoices(node, fileContent),
  onSelectDefinition: (node, file, architecture, entityFile) => selectDefinition(node.bindingKey ?? node.moduleName, file, architecture, entityFile),
  onOpenFile: (path, line) => void navigateTo(path, line),
  onFindInstances: (name) => {
    document.getElementById("ref-panel")?.remove();
    const sites = findInstancesOf(state.structures, name);
    if (sites.length === 0) {
      statusbar.hint(`${name} 未被例化`);
    } else if (sites.length === 1) {
      void navigateTo(sites[0].file, sites[0].line);
    } else {
      showInstancePanel(name, sites);
    }
  },
});

// ---------- 大纲 ----------

const outline = new OutlineView(outlineRootEl, {
  onJump: line => workspace.jumpToLine(line),
  onOpenSymbols: () => {
    const group = activeGroup();
    if (!group.tabs.activeTab) return;
    bottomPanels.restoreEditor();
    group.editor.focus();
    group.editor.trigger("rtl.outline", "editor.action.quickOutline", null);
  },
});

let outlineTimer: number | undefined;
/** 当前文件的大纲缓存：面包屑与光标跟随共用，避免光标移动时重复提取。 */
let currentOutline: OutlineItem[] = [];

function refreshOutline(): void {
  window.clearTimeout(outlineTimer);
  outlineTimer = window.setTimeout(() => {
    const g = activeGroup();
    const tab = g.tabs.activeTab;
    if (!tab) {
      currentOutline = [];
      outline.render([], "");
      return;
    }
    currentOutline = extractOutline(tab.model.getValue(), tab.path || tab.title);
    outline.render(currentOutline, tab.title);
    const line = g.editor.getPosition()?.lineNumber;
    if (line) {
      statusbar.setBreadcrumb(breadcrumbAt(currentOutline, line));
      outline.highlightLine(line);
    }
  }, 200);
}

// 工作区仅向当前活动组派发光标跟随事件。

// ---------- 全局搜索 ----------

function displayPath(file: string): string {
  return state.folder && file.startsWith(state.folder + "/")
    ? file.slice(state.folder.length + 1)
    : file;
}

const projectSearch = createProjectSearch();
window.addEventListener("pagehide", projectSearch.cancel, { once: true });
const searchPanel = new SearchPanel(searchRootEl, {
  onClose: () => { setSearchVisible(false); activeGroup().editor.focus(); },
  onFocus: () => setSearchVisible(true, false),
  onSearch: (query, options) => projectSearch.search([...state.contents].map(([path, cached]) => [path, { content: fileContent(path) ?? cached.content }]), query, options),
  onCancel: projectSearch.cancel,
  onOpen: (file, line, column, length) => void navigateTo(file, line, column, length),
  displayPath,
});

let projectReady = false;
let syntaxSerial = 0;
let runningSyntaxRequest = 0;
let lastSyntaxResult: SyntaxCheckResult | undefined;
let lastSyntaxOptions: typeof emptySyntaxCheckOptions | undefined;
let syntaxOptions = { ...emptySyntaxCheckOptions };
let syntaxRefreshTimer: number | undefined;
const SOURCE_MARKERS_KEY = "rtl-viewer.sourceProblemMarkers";
let sourceMarkersVisible = true;
try { sourceMarkersVisible = localStorage.getItem(SOURCE_MARKERS_KEY) !== "0"; }
catch { /* 偏好不可读取时默认显示源码标记。 */ }
setSourceMarkersVisible(sourceMarkersVisible);

function setSourceMarkersVisible(visible: boolean): void {
  const options = { renderValidationDecorations: visible ? "editable" : "off" } as const;
  editor.updateOptions(options);
  editor2.updateOptions(options);
}

const problemPanel = new ProblemPanel(document.getElementById("problem-root")!, {
  sourceMarkersVisible,
  onSourceMarkersChange: visible => {
    setSourceMarkersVisible(visible);
    try { localStorage.setItem(SOURCE_MARKERS_KEY, visible ? "1" : "0"); }
    catch { /* 保存失败时仍应用本次显示设置。 */ }
  },
  onConfigure: () => void configureSyntaxCheck(),
  onCancel: cancelRunningSyntaxCheck,
  onScopeChange: setAnalysisScope,
  onExport: format => void exportSyntaxReport(format),
  onOpen: diagnostic => void navigateTo(diagnostic.file, diagnostic.line, diagnostic.column),
  onClose: () => { setProblemsVisible(false); activeGroup().editor.focus(); },
  onIndicator: updateProblemIndicator,
});

function updateProblemIndicator(state: ProblemIndicator): void {
  const badge = document.getElementById("problem-indicator")!;
  const button = document.getElementById("problems-action")!;
  const counts = `${state.errors} 错误 · ${state.warnings} 警告 · ${state.infos} 提示`;
  const kind = state.running ? "running" : state.failed ? "error" : state.errors ? "error" : state.warnings ? "warning" : state.infos ? "info" : state.stale ? "stale" : "";
  const text = state.running ? "…" : state.failed ? "!" : state.errors ? String(state.errors) : state.warnings ? String(state.warnings) : state.infos ? String(state.infos) : state.stale ? "•" : "";
  badge.hidden = !text;
  badge.textContent = text;
  badge.className = `problem-indicator${kind ? ` ${kind}` : ""}`;
  const status = state.running ? "后台检查进行中" : state.failed ? "检查失败" : state.stale ? "结果等待复查" : counts;
  const detailed = state.running || state.failed || state.stale;
  button.title = `查看自动检查问题与后台进度\n${status}${detailed ? `\n${counts}` : ""}`;
  button.setAttribute("aria-label", `问题，${status}${detailed ? `，${counts}` : ""}`);
}

let markerFactsRevision = -1;
let markerExternal: SyntaxCheckResult | undefined;
let markerStale: boolean | undefined;
let markerScope: "top" | "project" | undefined;
let markerTopFiles: Set<string> | undefined;
function refreshProblemMarkers(force = false): void {
  if (!force && markerFactsRevision === factsScheduler.diagnosticsRevision && markerExternal === lastSyntaxResult && markerStale === problemPanel.isStale && markerScope === analysisScope && markerTopFiles === activeTopFiles) return;
  const models = new Map<string, { path: string; model: import("./editor/monaco").monaco.editor.ITextModel }>();
  for (const group of groups) for (const tab of group.tabs.allTabs) {
    if (tab.path) models.set(tab.uriKey, { path: tab.path, model: tab.model });
  }
  syncProblemMarkers(models.values(), lastSyntaxResult?.diagnostics ?? [], problemPanel.isStale, problemPanel.builtinDiagnostics);
  markerFactsRevision = factsScheduler.diagnosticsRevision;
  markerExternal = lastSyntaxResult;
  markerStale = problemPanel.isStale;
  markerScope = analysisScope;
  markerTopFiles = activeTopFiles;
}

async function configureSyntaxCheck(): Promise<void> {
  if (!state.folder) {
    statusbar.hint("请先打开工程");
    return;
  }
  if (runningSyntaxRequest) {
    statusbar.hint("请先取消当前检查，再修改配置");
    return;
  }
  const next = await showSyntaxOptionsDialog(syntaxOptions, {
    browseInclude: async () => configurationPath(await openFolderDialog()),
    browseLibrary: async () => configurationPath(await openFileDialog(state.folder)),
  });
  if (!next) return;
  const topologyChanged = syntaxOptions.top !== next.top || JSON.stringify(syntaxOptions.vhdlLibraries) !== JSON.stringify(next.vhdlLibraries);
  syntaxOptions = next;
  saveSyntaxOptions(state.folder, next);
  problemPanel.markStale();
  if (topologyChanged) {
    rebuildIndex();
    signalController.invalidate();
    renderTree();
    factsDone = factsTotal = 0;
    void factsScheduler.start();
  }
  refreshFactsViews();
  scheduleProjectSyntaxCheck();
}

function configurationPath(file: string | null): string | undefined {
  if (!file) return undefined;
  const normalized = normalizePath(file);
  const root = state.folder.toLowerCase().replace(/\/+$/, "");
  return normalized.toLowerCase().startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
}

let syntaxChangedWhileRunning = false;
let syntaxScopeScanner: ReturnType<typeof createStructureScanner> | undefined;
let syntaxBackendStarted = false;

function scheduleProjectSyntaxCheck(delay = 0): void {
  window.clearTimeout(syntaxRefreshTimer);
  if (!state.folder || !projectReady) return;
  syntaxRefreshTimer = window.setTimeout(() => {
    syntaxRefreshTimer = undefined;
    void runProjectSyntaxCheck();
  }, delay);
}

const loadSyntaxStubs = () => import("./app/syntax-stubs");

async function runProjectSyntaxCheck(): Promise<boolean> {
  window.clearTimeout(syntaxRefreshTimer);
  syntaxRefreshTimer = undefined;
  const folder = state.folder;
  if (!folder || !projectReady) return false;
  cancelProjectSyntaxCheck();
  const request = ++syntaxSerial;
  runningSyntaxRequest = request;
  syntaxBackendStarted = false;
  syntaxChangedWhileRunning = false;
  problemPanel.start();
  refreshFactsViews();
  const scanner = createStructureScanner();
  syntaxScopeScanner = scanner;
  try {
    moduleMetadataLoader.invalidateIps();
    const snapshots = new Map<string, { file: string; content: string; encoding: string }>();
    for (const group of groups) for (const tab of group.tabs.allTabs) {
      if (tab.dirty && tab.path && state.contents.has(indexedFilePath(state.contents, tab.path))) {
        const file = indexedFilePath(state.contents, tab.path);
        snapshots.set(file, { file, content: tab.model.getValue(), encoding: tab.encoding });
      }
    }
    const top = analysisScope === "top" ? effectiveAnalysisTop() : undefined;
    const contents = new Map([...state.contents].map(([file, value]) => [file, value.content]));
    for (const snapshot of snapshots.values()) contents.set(snapshot.file, snapshot.content);
    const structures = new Map(state.structures);
    for (const snapshot of snapshots.values()) structures.set(snapshot.file, await scanner.scan(snapshot.file, snapshot.content));
    scanner.dispose();
    if (syntaxScopeScanner === scanner) syntaxScopeScanner = undefined;
    if (request !== syntaxSerial || folder !== state.folder) return false;
    const libraries = configuredLibraries(folder, syntaxOptions);
    const scope = syntaxScope(structures, state.ips, state.definitionPreferences, effectiveAnalysisTop(), libraries);
    if (!syntaxChangedWhileRunning) {
      const scopeChanged = activeTopFiles.size !== scope.files.size || [...scope.files].some(file => !activeTopFiles.has(file));
      activeTopology = scope.topology;
      if (scopeChanged) activeTopFiles = scope.files;
      if (scopeChanged && analysisScope === "top") void factsScheduler.start();
    }
    const selection = selectDesign(scope.index, scope.variants, analysisScope === "project", file => contents.get(file));
    for (const [file, original] of contents) {
      const key = filePathKey(file);
      const ranges = selection.ranges.get(key);
      if (!ranges) continue;
      const content = selection.excluded.has(key) ? "" : selectedText(original, ranges);
      contents.set(file, content);
      snapshots.set(file, { file, content, encoding: "utf8" });
    }
    const projectFiles = projectHdlFiles().filter(file => !selection.excluded.has(filePathKey(file)));
    const selected = new Set(projectFiles.filter(file => analysisScope === "project" || !scope.topology.length || scope.files.has(filePathKey(file))));
    const dependencySources = projectFiles.map(actual => ({ actual, library: libraries.get(filePathKey(actual)) ?? "work" }));
    const dependencies = analysisScope === "top"
      ? syntaxDependencyFiles(dependencySources, selected, file => contents.get(file.actual) ?? "")
      : [...selected];
    const files = [...new Set([
      ...dependencies,
      ...projectFiles.filter(file => /\.(?:vh|svh)$/i.test(file)),
      ...syntaxOptions.vhdlLibraries.map(mapping => indexedFilePath(contents, configuredPath(folder, mapping.file))).filter(file => !selection.excluded.has(filePathKey(file))),
    ])];
    if (!files.length) {
      runningSyntaxRequest = 0;
      lastSyntaxResult = { requestId: syntaxSerial, checkedFiles: 0, cancelled: false, backends: [], diagnostics: [] };
      lastSyntaxOptions = undefined;
      syntaxChangedWhileRunning = false;
      problemPanel.finish(lastSyntaxResult);
      refreshFactsViews();
      statusbar.hint("当前工程没有可检查的 Verilog／VHDL 文件");
      return true;
    }
    const optionErrors = validateSyntaxOptions(syntaxOptions);
    if (optionErrors.length) {
      runningSyntaxRequest = 0;
      problemPanel.fail(`检查配置无效：${optionErrors.join("；")}`);
      refreshFactsViews();
      return false;
    }
    const { verilogEntityStubs, verilogPrimitiveStubs, verilogStub, vhdlSyntaxStubs, vhdlStub } = await loadSyntaxStubs();
    if (request !== syntaxSerial || folder !== state.folder) return false;
    const scopedIps = analysisScope === "project" ? state.ips : state.ips.filter(ip => scope.ipFiles.has(filePathKey(ip.file)));
    const selectedIps = scopedIps.filter(ip => {
      const definition = scope.index.resolve(ip.name);
      return definition?.isIp && filePathKey(definition.file) === filePathKey(ip.file);
    });
    const verilogModules = files.filter(file => /\.(?:v|sv)$/i.test(file)).flatMap(file => parseFileDetail(contents.get(file) ?? "", file));
    const occupied = new Set(verilogModules.map(module => module.name));
    const interfaces = await Promise.all(selectedIps.map(async ip => ({ ip, ...await moduleMetadataLoader.loadIpPorts(ip) })));
    const ipStubs = interfaces.filter(({ ip, ports }) => ports.length && !occupied.has(ip.name))
      .map(({ ip, ports, parameters }) => ({ name: ip.name, source: verilogStub(ip.name, ports, parameters) }));
    for (const stub of ipStubs) occupied.add(stub.name);
    const vhdlFiles = files.filter(file => /\.vhdl?$/i.test(file)).map(file => ({
      file, library: libraries.get(filePathKey(file)) ?? "work", content: contents.get(file) ?? "",
    }));
    const vhdlModules = vhdlFiles.flatMap(({ file, content }) => parseFileDetail(content, file));
    const limits: SyntaxCheckResult["diagnostics"] = [];
    const references = new Set(verilogModules.flatMap(module => module.instances.map(instance => instance.module)));
    const verilogVhdlStubs = verilogEntityStubs(vhdlModules, occupied, limits, references, scope.index);
    for (const stub of verilogVhdlStubs) occupied.add(stub.name);
    const primitiveStubs = verilogPrimitiveStubs(verilogModules, occupied);
    const ipVhdlStubs = interfaces.filter(({ ports }) => ports.length).map(({ ip, ports, parameters }) => ({
      name: ip.name, source: vhdlStub(ip.name, ports, parameters),
    }));
    const vhdlStubs = vhdlSyntaxStubs(vhdlModules, vhdlFiles, ipVhdlStubs);
    const stubs = [...ipStubs, ...verilogVhdlStubs, ...primitiveStubs];
    if (request !== syntaxSerial || folder !== state.folder) return false;
    const options = {
      ...syntaxOptions,
      top: top ?? "",
      includeDirs: syntaxOptions.includeDirs.map(path => configuredPath(folder, path)),
      vhdlLibraries: syntaxOptions.vhdlLibraries.map(mapping => ({ ...mapping, file: configuredPath(folder, mapping.file) })),
    };
    const checkedSources = new Map([...contents].map(([file, content]) => [filePathKey(file), content]));
    syntaxBackendStarted = true;
    const backendTop = scope.topology[0]?.bindingKey?.startsWith("vhdl:") ? undefined : top;
    const result = await runSyntaxCheck(folder, files, backendTop, request, progress => {
      if (request === syntaxSerial) problemPanel.update(progress);
    }, stubs, options, [...snapshots.values()], vhdlStubs);
    if (request !== syntaxSerial || folder !== state.folder) return false;
    result.diagnostics.push(...limits);
    if (!syntaxChangedWhileRunning) explainVerilatorSyntax(result.diagnostics, file => checkedSources.get(filePathKey(file)));
    runningSyntaxRequest = 0;
    lastSyntaxResult = result;
    lastSyntaxOptions = options;
    problemPanel.finish(result, syntaxChangedWhileRunning);
    refreshFactsViews();
    return !result.cancelled;
  } catch (error) {
    if (request !== syntaxSerial) return false;
    runningSyntaxRequest = 0;
    problemPanel.fail(error);
    refreshFactsViews();
    return false;
  } finally {
    scanner.dispose();
    if (syntaxScopeScanner === scanner) syntaxScopeScanner = undefined;
    if (request === syntaxSerial) syntaxBackendStarted = false;
  }
}

function cancelProjectSyntaxCheck(): void {
  window.clearTimeout(syntaxRefreshTimer);
  syntaxRefreshTimer = undefined;
  syntaxSerial++;
  syntaxScopeScanner?.dispose();
  syntaxScopeScanner = undefined;
  if (runningSyntaxRequest && syntaxBackendStarted) void cancelSyntaxCheck(runningSyntaxRequest);
  syntaxBackendStarted = false;
  runningSyntaxRequest = 0;
}

function cancelRunningSyntaxCheck(): void {
  if (runningSyntaxRequest && !syntaxBackendStarted) {
    cancelProjectSyntaxCheck();
    const hasPrevious = !!lastSyntaxResult;
    lastSyntaxResult = { ...(lastSyntaxResult ?? { checkedFiles: 0, backends: [], diagnostics: [] }), requestId: syntaxSerial, cancelled: true };
    problemPanel.finish(lastSyntaxResult, hasPrevious);
    refreshFactsViews();
  } else if (runningSyntaxRequest) void cancelSyntaxCheck(runningSyntaxRequest);
}

async function exportSyntaxReport(format: "html" | "csv"): Promise<void> {
  if (!state.folder || !problemPanel.hasResults || problemPanel.indicator.running) return;
  const folder = state.folder;
  try {
    if (lastSyntaxResult && problemPanel.isStale) {
      const choice = await choiceDialog("源码或检查配置已变化，外部诊断来自上次快照。", ["重新检查后导出", "导出上次结果", "取消"], 0);
      if (choice < 0 || choice === 2) return;
      if (choice === 0 && !(await runProjectSyntaxCheck())) return;
    }
    if (state.folder !== folder) return;
    if (problemPanel.indicator.running) {
      statusbar.hint("内置分析尚未完成，请等待完成后导出");
      return;
    }
    const generated = new Date();
    const external: SyntaxCheckResult = lastSyntaxResult ?? { requestId: 0, checkedFiles: 0, cancelled: false, backends: [], diagnostics: [] };
    const reportResult = { ...external, diagnostics: [...problemPanel.builtinDiagnostics, ...external.diagnostics] };
    const discovered = new Set([...projectHdlFiles(), ...scanIssues.filter(issue => issue.hdl).map(issue => issue.file)]);
    const scope = {
      name: analysisScope === "project" ? "全部工程" : `当前顶层（${effectiveAnalysisTop() ?? "未指定"}）`,
      discoveredHdl: discovered.size, selectedHdl: [...discovered].filter(inAnalysisScope).length,
    };
    const context = { options: lastSyntaxOptions ?? syntaxOptions, facts: factsScheduler.values().filter(item => inAnalysisScope(item.file) && !activeSelection.excluded.has(filePathKey(item.file))), scope, issues: scanIssues, stale: problemPanel.isStale, failure: problemPanel.failureMessage };
    const content = format === "html" ? syntaxReportHtml(folder, reportResult, generated, context) : syntaxReportCsv(reportResult, context);
    const path = await saveReportDialog(format, `${folder}/${reportFileName(folder, format, generated)}`);
    if (!path) return;
    await writeFile(path, content, "utf8");
    statusbar.hint(`检查报告已导出：${path}`);
  } catch (error) {
    statusbar.error(`导出检查报告失败：${String(error)}`);
  }
}

function reportFileName(folder: string, format: "html" | "csv", date: Date): string {
  const project = folder.split(/[\\/]/).filter(Boolean).pop() || "rtl-project";
  const pad = (value: number) => String(value).padStart(2, "0");
  const timestamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `${project}-check-${timestamp}.${format}`;
}

let factsDone = 0, factsTotal = 0;
let analysisScope: "top" | "project" = "top";
let activeTopFiles = new Set<string>();
let activeSelection = emptySelection();
let activeAnalysisIndex = state.index;
let scanIssues: ScanIssue[] = [];
let activeTopology: import("./model/hierarchy").TreeNode[] = [];
const statsPanel = new StatsPanel(document.getElementById("stats-root")!, {
  displayPath,
  onOpenFile: (file, line) => void navigateTo(file, line),
  onOpenProblems: filter => {
    problemPanel.setDisplayFilter(filter);
    setProblemsVisible(true);
  },
  onScopeChange: setAnalysisScope,
  onClose: () => { setStatsVisible(false); activeGroup().editor.focus(); },
});

let searchWasVisible = false;
const bottomPanels = new BottomPanels(document.getElementById("bottom-panels")!, {
  search: searchRootEl, flow: document.getElementById("signal-flow")!, problems: document.getElementById("problem-root")!, stats: document.getElementById("stats-root")!,
}, () => {
  const searchVisible = bottomPanels.isVisible("search");
  if (searchWasVisible && !searchVisible) searchPanel.cancel();
  searchWasVisible = searchVisible;
  document.getElementById("search-action")!.setAttribute("aria-expanded", String(searchVisible));
  document.getElementById("flow-action")!.setAttribute("aria-expanded", String(bottomPanels.isVisible("flow")));
  document.getElementById("stats-action")!.setAttribute("aria-expanded", String(bottomPanels.isVisible("stats")));
  document.getElementById("problems-action")!.setAttribute("aria-expanded", String(bottomPanels.isVisible("problems")));
}, panel => {
  if (panel === "problems") problemPanel.refresh();
  else if (panel === "stats") statsPanel.refresh();
});

function setSearchVisible(visible: boolean, focus = true): void {
  if (visible) bottomPanels.show("search");
  else bottomPanels.hide("search");
  if (visible && focus) searchPanel.focus();
}

function setProblemsVisible(visible: boolean): void {
  if (visible) bottomPanels.show("problems");
  else bottomPanels.hide("problems");
}

function setStatsVisible(visible: boolean): void {
  if (visible) bottomPanels.show("stats");
  else bottomPanels.hide("stats");
}

// ---------- 按需模块元数据（补全与 IP stub） ----------

const moduleMetadataLoader = createModuleMetadataLoader({
  ips: () => state.ips,
  resolveModule: (name) => state.index.resolve(name),
  fileContent,
  fileToken,
});
const { modulePorts, moduleParameters } = moduleMetadataLoader;

/** 打开中的标签页用当前缓冲区（含未保存修改），否则用扫描缓存。两组标签都查。 */
function fileContent(file: string): string | undefined {
  for (const g of groups) {
    const tab = g.tabs.findTab(file);
    if (tab) return tab.model.getValue();
  }
  return state.contents.get(indexedFilePath(state.contents, file))?.content;
}

/** 与 fileContent 同源的缓存令牌；重建的 model 即使版本相同也必须失效。 */
function fileToken(file: string): FileVersion {
  for (const g of groups) {
    const tab = g.tabs.findTab(file);
    if (tab) return { identity: tab.model, version: tab.model.getVersionId() };
  }
  const path = indexedFilePath(state.contents, file);
  return { identity: path, version: state.contents.get(path)?.content };
}

// 补全：当前文件信号、语法关键字、模块名（选中时懒解析端口出例化骨架）
registerCompletionProviders({
  allDefs: () => state.index.allDefs(),
  modulePorts,
  moduleParameters,
});

// ---------- Ctrl+Shift+O 文件符号（与侧栏大纲共用 extractOutline） ----------

const IDENT_RE = /^[A-Za-z_]\w*$/;

const SYMBOL_KINDS: Record<string, monaco.languages.SymbolKind> = {
  module: monaco.languages.SymbolKind.Module,
  architecture: monaco.languages.SymbolKind.Namespace,
  signal: monaco.languages.SymbolKind.Variable,
  process: monaco.languages.SymbolKind.Method,
  function: monaco.languages.SymbolKind.Function,
  instance: monaco.languages.SymbolKind.Struct,
};

const symbolProvider: monaco.languages.DocumentSymbolProvider = {
  provideDocumentSymbols(model) {
    const items = extractOutline(model.getValue(), model.uri.path);
    const total = model.getLineCount();
    return items.map((it, idx) => {
      // 范围延伸到下一个符号起点；同一条目同行（多信号声明）时收敛为单行
      const next = idx + 1 < items.length ? items[idx + 1].line : total + 1;
      const endLine = Math.max(it.line, next - 1);
      return {
        name: it.name,
        detail: OUTLINE_KIND_LABELS[it.kind],
        kind: SYMBOL_KINDS[it.kind] ?? monaco.languages.SymbolKind.Variable,
        range: new monaco.Range(it.line, 1, endLine, 1),
        selectionRange: new monaco.Range(it.line, 1, it.line, 1),
        tags: [],
      };
    });
  },
};
monaco.languages.registerDocumentSymbolProvider("verilog", symbolProvider);
monaco.languages.registerDocumentSymbolProvider("vhdl", symbolProvider);

function selectTreeInstance(node: TreeNode): void {
  treeContextPath = node.key;
}

function markResultsStale(): void {
  signalController.invalidate();
  searchPanel.markStale();
  if (runningSyntaxRequest) syntaxChangedWhileRunning = true;
  problemPanel.markStale();
  refreshProblemMarkers();
}

// ---------- 按需信号链：显式追踪，浏览源码不改变目标 ----------
let treeContextPath: string | undefined;
const signalController = createSignalController(document.getElementById("signal-flow")!, {
  editor: () => activeGroup().editor,
  files: () => state.contents.keys(),
  structures: () => state.structures,
  index: () => state.index,
  topName: () => state.topName,
  instancePath: () => treeContextPath,
  fileContent,
  isOpen: file => groups.some(group => !!group.tabs.findTab(file)),
  close: () => { setSignalFlowVisible(false); document.getElementById("flow-action")!.focus(); },
  navigate: (file, line) => navigateTo(file, line),
  hint: message => statusbar.hint(message),
});
bottomPanels.attachFlowHeader(document.querySelector<HTMLElement>("#signal-flow .flow-head")!);

function setSignalFlowVisible(visible: boolean): void {
  if (visible) bottomPanels.show("flow");
  else bottomPanels.hide("flow");
}

function toggleSignalFlow(): void {
  const visible = document.getElementById("signal-flow")!.hidden;
  setSignalFlowVisible(visible);
}

/** 「查看例化处」结果面板：多处例化时列出父模块与位置，点击跳转。 */
function showInstancePanel(name: string, sites: InstanceSite[]): void {
  bottomPanels.restoreEditor();
  document.getElementById("ref-panel")?.remove();
  const panel = document.createElement("div");
  panel.id = "ref-panel";

  const head = document.createElement("div");
  head.className = "ip-panel-head";
  const title = document.createElement("span");
  title.textContent = `${name} 被例化于 ${sites.length} 处`;
  const close = document.createElement("span");
  close.className = "ip-panel-close";
  setIcon(close, "close");
  close.addEventListener("click", () => panel.remove());
  head.append(title, close);
  panel.appendChild(head);

  const body = document.createElement("div");
  body.className = "ip-panel-body";
  for (const site of sites) {
    const row = document.createElement("div");
    row.className = "ref-row";
    const parent = document.createElement("span");
    parent.className = "ref-parent";
    parent.textContent = site.parent;
    const loc = document.createElement("span");
    loc.className = "ref-loc";
    loc.textContent = `${displayPath(site.file)}:${site.line}`;
    row.append(parent, loc);
    row.addEventListener("click", () => void navigateTo(site.file, site.line));
    body.appendChild(row);
  }
  panel.appendChild(body);
  document.getElementById("main-area")!.appendChild(panel);
}

/**
 * 全局命令处理菜单与键位；每组另注册命令面板入口，沿用所属编辑器分发。
 */
function registerEditorActions(): void {
  registerColumnActions();
  registerEditorAction({ id: "rtl.signal-flow", label: "追踪此信号", contextMenuGroupId: "navigation", run: ed => { focusGroup(groups.findIndex(g => g.editor === ed)); setSignalFlowVisible(true); return signalController.analyze(); } });
  // 自动换行切换：Monaco standalone 自带 editor.action.toggleWordWrap（含 Alt+Z），
  // 存在时只补右键菜单入口，不再绑快捷键避免双触发。
  {
    const builtin = editor.getAction("editor.action.toggleWordWrap");
    registerEditorAction({
      id: "rtl.toggle-word-wrap",
      label: "切换自动换行",
      contextMenuGroupId: "view",
      contextMenuOrder: 1,
      ...(builtin ? {} : { keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ] }),
      run: (ed) => {
        const act = ed.getAction("editor.action.toggleWordWrap");
        if (act) {
          void act.run();
          return;
        }
        const on = ed.getOption(monaco.editor.EditorOption.wordWrap) !== "off";
        ed.updateOptions({ wordWrap: on ? "off" : "on" });
      },
    });
  }

  // 同名文本：选中或光标下的标识符 → 全局搜索（整词），Shift+F12 / 右键菜单。
  registerEditorAction({
    id: "rtl.find-references",
    label: "查找同名文本",
    keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12],
    contextMenuGroupId: "navigation",
    contextMenuOrder: 1,
    run: (ed) => {
      const model = ed.getModel();
      if (!model) return;
      const sel = ed.getSelection();
      const selText = sel ? model.getValueInRange(sel) : "";
      const pos = ed.getPosition();
      const word = IDENT_RE.test(selText)
        ? selText
        : pos
          ? model.getWordAtPosition(pos)?.word
          : undefined;
      if (!word) {
        statusbar.hint("光标不在标识符上");
        return;
      }
      searchPanel.searchAll(word, model?.getLanguageId() !== "vhdl");
    },
  });

  registerEditorAction({
    id: "rtl.move-other", label: "移动到另一视图", contextMenuGroupId: "view", contextMenuOrder: 0,
    run: () => { const tab = activeGroup().tabs.activeTab; if (tab) return workspace.transferTab(workspace.activeIndex, tab, false); },
  });
  // 克隆共享 model，两个视图保留各自的阅读状态。
  registerEditorAction({
    id: "rtl.split-other",
    label: "克隆到另一视图",
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyV],
    keybindingContext: "editorTextFocus",
    contextMenuGroupId: "view",
    contextMenuOrder: 1,
    run: () => void openInOtherGroup(),
  });
}

// ---------- 编辑组（两个视图，同文件共享 model） ----------

const workspace = createEditorWorkspace([editor, editor2], {
  restoreEditor: () => bottomPanels.restoreEditor(),
  cachedFile: file => state.contents.get(indexedFilePath(state.contents, file)),
  onFileDiscarded: path => {
    const file = indexedFilePath(state.contents, path);
    if (!state.contents.has(file)) return;
    markResultsStale();
    factsScheduler.schedule(file);
    refreshFactsViews();
    scheduleProjectSyntaxCheck();
  },
  onFileChanged: (path, content, encoding, mtime) => {
    path = indexedFilePath(state.contents, path);
    // 独立打开、新建／另存为的文件由扫描接纳，不绕过 EDA 与 IP 边界。
    if (!state.contents.has(path)) return;
    if (state.contents.get(path)?.content !== content) markResultsStale();
    state.contents.set(path, { content, encoding, mtime });
    updateStructure(path, content);
    factsScheduler.schedule(path);
    refreshFactsViews();
    scheduleProjectSyntaxCheck(2000);
  },
  onActiveChange: group => {
    bottomPanels.restoreEditor();
    const tab = group.tabs.activeTab;
    statusbar.update(tab?.model.getLanguageId() ?? null, tab?.encoding ?? null);
    const pos = tab && group.editor.getPosition();
    if (pos) statusbar.setPosition(`行 ${pos.lineNumber}，列 ${pos.column}`);
    refreshOutline();
    refreshProblemMarkers(true);
  },
  onContentChange: active => { markResultsStale(); if (active) { refreshOutline(); scheduleFactsRefresh(); scheduleProjectSyntaxCheck(2000); } },
  onCursorChange: line => {
    statusbar.setBreadcrumb(breadcrumbAt(currentOutline, line));
    outline.highlightLine(line);
  },
  hint: message => statusbar.hint(message),
  projectFolder: () => state.folder,
  openFolder: () => void openProject(),
  openSourceFile: () => void openSourceFile(),
  openSearch: () => setSearchVisible(true),
  newFile: () => void activeGroup().tabs.newFile(preferredNewFileType(), state.folder),
});
const { groups, activeGroup, focusGroup, navigateTo, navBack, navForward,
  openInOtherGroup, openFile: openProjectFile } = workspace;
const factsViewRefresh = createCoalescedRefresh(() => refreshFactsViews());
function readFactsView() {
  const files = analysisHdlFiles();
  const facts = factsScheduler.values().filter(item => inAnalysisScope(item.file) && !activeSelection.excluded.has(filePathKey(item.file)));
  const diagnostics = factsScheduler.diagnosticValues().filter(item => !item.file || inAnalysisScope(item.file) && !activeSelection.excluded.has(filePathKey(item.file)))
    .concat(activeSelection.limitations.filter(item => analysisScope === "project" || !activeTopFiles.size || activeTopFiles.has(filePathKey(item.file))));
  return { revision: factsScheduler.diagnosticsRevision, scope: analysisScope, topFiles: activeTopFiles, files, facts, diagnostics };
}
let factsView: ReturnType<typeof readFactsView> | undefined;
let combinedView: { builtin: typeof problemPanel.builtinDiagnostics; external?: SyntaxCheckResult; diagnostics: SyntaxCheckResult["diagnostics"] } | undefined;
function refreshFactsViews(): void {
  factsViewRefresh.cancel();
  if (!factsView || factsView.revision !== factsScheduler.diagnosticsRevision || factsView.scope !== analysisScope || factsView.topFiles !== activeTopFiles) factsView = readFactsView();
  const { files, facts, diagnostics } = factsView;
  if (combinedView?.builtin !== diagnostics || combinedView.external !== lastSyntaxResult) {
    combinedView = { builtin: diagnostics, external: lastSyntaxResult, diagnostics: lastSyntaxResult ? [...diagnostics, ...lastSyntaxResult.diagnostics] : diagnostics };
  }
  problemPanel.setScope(analysisScope, effectiveAnalysisTop());
  problemPanel.setBuiltins(diagnostics, factsDone > 0 || diagnostics.length > 0, factsScheduler.running || factsTotal > 0 && factsDone < factsTotal);
  statsPanel.render({
    facts,
    files,
    diagnostics: combinedView.diagnostics,
    done: factsDone,
    total: factsTotal,
    external: lastSyntaxResult,
    running: runningSyntaxRequest !== 0,
    stale: problemPanel.isStale,
    scope: analysisScope,
    topName: effectiveAnalysisTop(),
    topology: activeTopology,
    limitedFiles: activeSelection.limitedFiles,
  });
  refreshProblemMarkers();
}

function setAnalysisScope(scope: "top" | "project"): void {
  if (analysisScope === scope) return;
  analysisScope = scope;
  renderTree();
  if (runningSyntaxRequest) syntaxChangedWhileRunning = true;
  problemPanel.markStale();
  factsDone = factsTotal = 0;
  refreshFactsViews();
  void factsScheduler.start();
  scheduleProjectSyntaxCheck();
}

function inAnalysisScope(file: string): boolean {
  const key = filePathKey(file);
  return (!activeSelection.excluded.has(key) || activeSelection.limitedFiles.has(key)) && (analysisScope === "project" || !activeTopology.length || activeTopFiles.has(key));
}

function effectiveAnalysisTop(): string | undefined {
  return syntaxOptions.top || state.topName || state.autoTop;
}

function analysisHdlFiles(): string[] {
  return projectHdlFiles().filter(inAnalysisScope);
}

function projectHdlFiles(): string[] {
  return [...state.contents.keys()].filter(file => /\.(?:v|sv|vh|svh|vhd|vhdl)$/i.test(file));
}

async function captureFactsInputs(signal: AbortSignal) {
  const dirty = new Map<string, string>();
  for (const group of groups) for (const tab of group.tabs.allTabs) {
    if (tab.dirty && tab.path) {
      const file = indexedFilePath(state.contents, tab.path);
      if (state.contents.has(file)) dirty.set(file, tab.model.getValue());
    }
  }
  const read = (file: string) => dirty.get(file) ?? state.contents.get(file)?.content;
  if (dirty.size) {
    const scanner = createStructureScanner();
    signal.addEventListener("abort", scanner.dispose, { once: true });
    try {
      const structures = new Map(state.structures);
      for (const [file, content] of dirty) structures.set(file, await scanner.scan(file, content));
      if (signal.aborted) return [];
      const scope = syntaxScope(structures, state.ips, state.definitionPreferences, effectiveAnalysisTop(), configuredLibraries(state.folder, syntaxOptions));
      activeTopology = scope.topology;
      activeTopFiles = scope.files;
      activeAnalysisIndex = scope.index;
      activeSelection = selectDesign(scope.index, scope.variants, analysisScope === "project", read);
    } finally {
      signal.removeEventListener("abort", scanner.dispose);
      scanner.dispose();
    }
  } else {
    const h = buildHierarchy(state.index, state.structures, effectiveAnalysisTop(), configuredLibraries(state.folder, syntaxOptions));
    activeTopology = h.tops;
    const scope = topologyScope(state.index, h.tops);
    activeTopFiles = scope.files;
    activeAnalysisIndex = state.index;
    activeSelection = selectDesign(state.index, scope.variants, analysisScope === "project", read);
  }
  return analysisHdlFiles().filter(file => !activeSelection.excluded.has(filePathKey(file))).map(file => {
    const ranges = activeSelection.ranges.get(filePathKey(file));
    return { file, content: selectedText(read(file) ?? "", ranges, true), selection: ranges && JSON.stringify(ranges) };
  });
}

const factsScheduler = createFactsScheduler({
  files: captureFactsInputs,
  index: () => activeAnalysisIndex,
  projectFiles: projectHdlFiles,
  priorityFile: () => activeGroup().tabs.activeTab?.path,
  result: factsViewRefresh.schedule,
  progress: (done, total) => { factsDone = done; factsTotal = total; factsViewRefresh.schedule(); },
  complete: factsViewRefresh.flush,
});
function scheduleFactsRefresh(): void {
  const tab = activeGroup().tabs.activeTab;
  if (!tab?.path) return;
  const file = indexedFilePath(state.contents, tab.path);
  if (!state.contents.has(file)) return;
  const running = factsScheduler.running;
  factsScheduler.schedule(file);
  if (!running) refreshFactsViews();
}
registerEditorActions();
window.addEventListener("pagehide", () => { workspace.dispose(); problemPanel.dispose(); }, { once: true });

// Tauri 宿主负责标题栏拖动与双击最大化；纯浏览器预览不显示不可用的窗口按钮。
if (!new URLSearchParams(location.search).has("e2e") && (await import("@tauri-apps/api/core")).isTauri()) {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const disposeControls = await attachWindowControls(document.getElementById("window-controls")!, getCurrentWindow(), async () => {
      if (document.querySelector(".choice-overlay")) return false;
      return TabManager.confirmExit(groups.map(group => group.tabs));
    }, message => statusbar.hint(message));
    window.addEventListener("pagehide", disposeControls, { once: true });
  } catch (error) { statusbar.error(`窗口控制初始化失败：${String(error)}`); }
}

function updateStructure(path: string, content: string): void {
  if (!state.folder) return;
  // 只索引当前工程内的文件：换工程后残留旧标签的保存/重载不得写入新索引（Windows 路径大小写不敏感）
  if (!path.toLowerCase().startsWith(state.folder.toLowerCase() + "/") || !state.structures.has(path)) return;
  if (isGeneratedNetlist(path, content)) {
    state.structures.delete(path); state.contents.delete(path);
  } else state.structures.set(path, scanStructure(content, path));
  rebuildIndex();
  renderTree();
}

function rebuildIndex(): void {
  const index = new ModuleIndex(configuredLibraries(state.folder, syntaxOptions));
  for (const modules of state.structures.values()) {
    index.addStructure(modules);
  }
  for (const ip of state.ips) {
    index.addIp(ip.name, ip.file);
  }
  index.restorePreferences(state.definitionPreferences);
  state.index = index;
}

function selectDefinition(name: string, file: string, architecture?: string, entityFile?: string): void {
  if (!state.index.setPreferred(name, file, architecture, entityFile)) return;
  state.definitionPreferences = state.index.savedPreferences();
  saveDefinitionPreferences();
  signalController.invalidate();
  if (runningSyntaxRequest) syntaxChangedWhileRunning = true;
  problemPanel.markStale();
  factsDone = factsTotal = 0;
  renderTree();
  refreshFactsViews();
  void factsScheduler.start();
  scheduleProjectSyntaxCheck();
  statusbar.hint(`${name} 已指定使用 ${file}`);
}

function renderTree(): void {
  const libraries = configuredLibraries(state.folder ?? "", syntaxOptions);
  const h: Hierarchy = buildHierarchy(state.index, state.structures, state.topName, libraries);
  state.autoTop = h.autoTop;
  const analysisTop = effectiveAnalysisTop();
  activeTopology = analysisTop === (state.topName || state.autoTop) ? h.tops : buildHierarchy(state.index, state.structures, analysisTop, libraries).tops;
  const scope = topologyScope(state.index, activeTopology);
  activeTopFiles = scope.files;
  activeAnalysisIndex = state.index;
  activeSelection = selectDesign(state.index, scope.variants, analysisScope === "project", file => state.contents.get(file)?.content);
  tree.render(h, state.constraints);
}

// ---------- 进度提示 ----------

function setProgress(text: string): void {
  const el = document.getElementById("progress");
  if (el) el.textContent = text;
}

// ---------- 最近打开的工程 ----------

const RECENT_KEY = "rtl-viewer.recentProjects";

function loadRecents(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    // 存量条目可能来自归一之前的版本，读出时统一
    return Array.isArray(list) ? [...new Set(list.filter((p) => typeof p === "string").map(normalizePath))] : [];
  } catch {
    return [];
  }
}

function saveRecents(list: string[]): void {
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 8)));
}

function loadDefinitionPreferences(folder: string): Map<string, DefinitionPreference> {
  try {
    const saved = JSON.parse(localStorage.getItem(`rtl-viewer.definitionPreferences.${folder.toLowerCase()}`) ?? "{}");
    const preferences = new Map<string, DefinitionPreference>();
    for (const [key, value] of Object.entries(saved)) {
      if (typeof value === "string") preferences.set(key, value);
      else if (value && typeof value === "object" && "file" in value && typeof value.file === "string"
        && (!("architecture" in value) || typeof value.architecture === "string")
        && (!("entityFile" in value) || typeof value.entityFile === "string")) preferences.set(key, value as DefinitionPreference);
    }
    return preferences;
  } catch {
    return new Map();
  }
}

function saveDefinitionPreferences(): void {
  if (!state.folder) return;
  localStorage.setItem(`rtl-viewer.definitionPreferences.${state.folder.toLowerCase()}`, JSON.stringify(Object.fromEntries(state.definitionPreferences)));
}

const recentMenu = new RecentMenu(document.getElementById("sidebar")!, {
  onPick: (path) => void openRecent(path),
  onRemove: (path) => {
    saveRecents(loadRecents().filter((p) => p !== path));
    recentMenu.setItems(loadRecents());
  },
});
recentMenu.setItems(loadRecents());

function addRecent(path: string): void {
  const list = loadRecents().filter((p) => p !== path);
  list.unshift(path);
  saveRecents(list);
  recentMenu.setItems(list);
}

/** 打开最近工程条目：先确认目录还在，不在了提示并移除。 */
async function openRecent(path: string): Promise<void> {
  if (await pathExists(path)) {
    await openFolder(path);
  } else {
    statusbar.hint("文件夹已不存在");
    saveRecents(loadRecents().filter((p) => p !== path));
    recentMenu.setItems(loadRecents());
  }
}

// ---------- 打开工程 ----------

/** 拖入窗口的路径：是文件夹则打开为工程，否则提示。 */
async function handleDroppedPaths(paths: string[]): Promise<void> {
  const dir = paths[0] ? normalizePath(paths[0]) : "";
  if (!dir) return;
  if (await isDirectory(dir)) {
    await openFolder(dir);
  } else {
    statusbar.hint("请拖入源码文件夹");
  }
}

// OS 级拖放（Tauri 窗口事件）；纯浏览器 e2e 环境注册失败时静默跳过
try {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().onDragDropEvent((event) => {
    if (event.payload.type === "drop") void handleDroppedPaths(event.payload.paths);
  });
} catch {
  // 非 Tauri 环境无窗口事件
}

async function openProject(): Promise<void> {
  const folder = await openFolderDialog();
  if (folder) await openFolder(folder);
}

let preparingProject = false;

async function openFolder(folder: string): Promise<void> {
  if (preparingProject) return;
  preparingProject = true;
  try { if (!(await workspace.closeAll())) return; }
  finally { preparingProject = false; }
  watcher.stop();
  window.clearTimeout(syntaxRefreshTimer);
  cancelProjectSyntaxCheck();
  factsScheduler.clear();
  projectReady = false;
  lastSyntaxResult = undefined;
  lastSyntaxOptions = undefined;
  problemPanel.clear();
  setProblemsVisible(false);
  setStatsVisible(false);
  factsDone = factsTotal = 0;
  analysisScope = "top";
  activeTopFiles = new Set();
  activeSelection = emptySelection();
  scanIssues = [];
  activeTopology = [];
  statsPanel.render({ facts: [], files: [], diagnostics: [], done: 0, total: 0, running: false, stale: false, scope: "top" });
  state.folder = folder;
  state.definitionPreferences = loadDefinitionPreferences(folder);
  syntaxOptions = loadSyntaxOptions(folder);
  updateProjectChrome();
  workspace.refreshChrome();
  setSignalFlowVisible(false);
  signalController.reset();
  treeContextPath = undefined;
  tree.reset();
  addRecent(folder);
  state.topName = undefined;
  state.autoTop = undefined;
  state.structures.clear();
  state.contents.clear();
  state.ips = [];
  state.constraints = [];
  moduleMetadataLoader.reset();
  workspace.resetHistory();
  searchPanel.clear();

  await projectScanner.scan(folder);
}

function updateProjectChrome(): void {
  document.querySelectorAll<HTMLButtonElement>("#open-project-control button").forEach(button => {
    button.classList.toggle("btn-primary", !state.folder);
    button.classList.toggle("btn-ghost", !!state.folder);
  });
  const name = state.folder.split(/[\\/]/).filter(Boolean).pop() || "未打开工程";
  for (const id of ["project-name", "project-title"]) {
    const el = document.getElementById(id)!;
    el.textContent = name;
    el.title = state.folder;
  }
  document.getElementById("sidebar-foot")!.textContent = state.folder ? "本地工程 · " + name : "本地工程";
  document.getElementById("sidebar-foot")!.title = state.folder;
}

// ---------- 外部变更监视 ----------

const watcher = createExternalWatcher({
  folder: () => state.folder,
  contents: state.contents,
  structures: state.structures,
  ips: () => state.ips,
  setIps: (ips) => {
    const changed = ips.length !== state.ips.length || ips.some((ip, index) => ip.name !== state.ips[index]?.name || ip.file !== state.ips[index]?.file);
    state.ips = ips;
    if (changed) moduleMetadataLoader.invalidateIps();
  },
  constraints: () => state.constraints,
  setConstraints: (constraints) => { state.constraints = constraints; },
  tabs: groups.map((g) => g.tabs),
  hint: (message) => statusbar.hint(message),
  markResultsStale,
  onScanIssues: issues => { scanIssues = issues; },
  onFilesChanged: () => {
    void factsScheduler.start();
    scheduleProjectSyntaxCheck(2000);
    refreshFactsViews();
  },
  updateStructure,
  rebuildIndex,
  renderTree,
});

const projectScanner = createProjectScanner({
  contents: state.contents,
  structures: state.structures,
  setIps: ips => { state.ips = ips; },
  setConstraints: files => { state.constraints = files; },
  progress: setProgress,
  complete: issues => {
    scanIssues = issues;
    projectReady = true;
    rebuildIndex(); renderTree(); watcher.start(issues);
    setProgress(issues.length ? `部分载入：${issues.length} 项失败` : "");
    void factsScheduler.start();
    scheduleProjectSyntaxCheck();
    if (issues.length) {
      const details = issues.slice(0, 20).map(issue => `${issue.file}\n${issue.reason}`).join("\n\n");
      void appAlert(`工程已部分载入，${issues.length} 个文件或目录未能读取。已载入的文件仍可使用。\n\n${details}${issues.length > 20 ? `\n\n另有 ${issues.length - 20} 项失败。` : ""}`);
    }
  },
  failed: async error => {
    projectReady = false;
    state.folder = "";
    updateProjectChrome(); workspace.refreshChrome(); setProgress(""); rebuildIndex(); renderTree();
    await appAlert(`打开工程失败：${String(error)}`);
  },
});
window.addEventListener("pagehide", () => { factsViewRefresh.cancel(); projectScanner.cancel(); watcher.stop(); cancelProjectSyntaxCheck(); factsScheduler.dispose(); }, { once: true });

// ---------- 树节点打开 ----------

// 跳转到定义：目标文件未打开时 standalone Monaco 默认静默失败，注册 opener 接管打开
monaco.editor.registerEditorOpener({
  openCodeEditor: (_source, resource, selectionOrPosition) => {
    const path = pathFromUri(resource);
    if (!state.folder || !path.toLowerCase().startsWith(state.folder.toLowerCase() + "/")) {
      return false;
    }
    const line =
      selectionOrPosition && "startLineNumber" in selectionOrPosition
        ? selectionOrPosition.startLineNumber
        : selectionOrPosition?.lineNumber;
    void navigateTo(path, line);
    return true;
  },
});

async function openTreeNode(node: TreeNode): Promise<void> {
  selectTreeInstance(node);
  // 单击进模块定义（直觉操作）；例化点由节点行的跳例化图标进入
  if (node.file) {
    await navigateTo(node.file, node.line);
    return;
  }
  // unresolved 节点无定义位置，退到例化点
  if (node.instFile && node.instLine !== undefined) {
    await navigateTo(node.instFile, node.instLine);
  }
}

// ---------- 全局快捷键与编辑联动 ----------

async function openSourceFile(): Promise<void> {
  const idx = workspace.activeIndex;
  try {
    const file = await openFileDialog(activeGroup().tabs.activeTab?.path || state.folder || undefined);
    if (file) await openProjectFile(file, undefined, idx);
  } catch (error) {
    statusbar.error(`打开文件失败：${String(error)}`);
  }
}

registerAppShortcuts({
  newFile: () => activeGroup().tabs.newFile(preferredNewFileType(), state.folder),
  openFile: openSourceFile,
  openProject,
  save: () => activeGroup().tabs.save(),
  saveAs: () => activeGroup().tabs.saveAs(),
  saveAll: workspace.saveAll,
  close: async () => {
    const tab = activeGroup().tabs.activeTab;
    if (tab) await activeGroup().tabs.close(tab);
  },
  closeAll: () => workspace.closeAll(),
  reload: () => activeGroup().tabs.reload(),
  cycleTab: delta => activeGroup().tabs.cycleTab(delta),
  switchView: workspace.switchView,
  recent: () => recentMenu.toggle(),
  search: () => searchPanel.focus(),
  back: navBack,
  forward: navForward,
  error: error => statusbar.error(`快捷操作失败：${String(error)}`),
});
