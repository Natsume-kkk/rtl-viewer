import { scanFolder, readFile, fileStates, type ScanIssue } from "../ipc";
import { scanStructure, parseXci } from "../parser";
import type { ModuleInfo, IpInfo } from "../parser";
import type { TabManager } from "../editor/tabs";
import { projectFiles, isGeneratedNetlist } from "./project-files";
import { indexedFilePath } from "../file-path";

export interface CachedFile {
  content: string;
  encoding: string;
  /** 读取时的磁盘 mtime，外部变更检测基准 */
  mtime: number;
}

export interface ExternalWatchContext {
  folder(): string;
  contents: Map<string, CachedFile>;
  structures: Map<string, ModuleInfo[]>;
  ips(): IpInfo[];
  setIps(ips: IpInfo[]): void;
  constraints(): string[];
  setConstraints(constraints: string[]): void;
  /** 两组编辑器的标签管理器：判断文件是否打开、脏标签与警示徽章 */
  tabs: TabManager[];
  hint(message: string): void;
  markResultsStale(): void;
  onFilesChanged(): void;
  onScanIssues?(issues: ScanIssue[]): void;
  updateStructure(path: string, content: string): void;
  rebuildIndex(): void;
  renderTree(): void;
}

export function createExternalWatcher(ctx: ExternalWatchContext): { start(issues?: ScanIssue[]): void; stop(): void } {
  let watchTimer: number | undefined;
  let watchPollCount = 0;
  let generation = 0;
  let polling: number | undefined;
  const excludedNetlists = new Map<string, number>();
  const missingFiles = new Set<string>();
  const reloadIssues = new Map<string, ScanIssue>();
  let scanIssues: ScanIssue[] = [];

  function publishIssues(): void {
    ctx.onScanIssues?.([...scanIssues, ...reloadIssues.values()]);
  }

  function stop(): void {
    window.clearInterval(watchTimer);
    watchTimer = undefined;
    generation++;
    watchPollCount = 0;
    excludedNetlists.clear();
    missingFiles.clear();
    reloadIssues.clear();
    scanIssues = [];
  }

  function start(issues: ScanIssue[] = []): void {
    stop();
    scanIssues = issues;
    watchTimer = window.setInterval(() => void pollExternalChanges(), 4000);
  }

  /** 轮询已索引文件的 mtime：干净标签静默重载，脏标签打警示徽章，未打开的增量重扫；每 4 轮 diff 一次目录增删。 */
  async function pollExternalChanges(): Promise<void> {
    // 单轮 poll 含全量目录 diff，可能超过轮询间隔；无守卫时 setInterval 并发重入，
    // 两轮 rescanFolderDiff 基于同一旧快照会把同一新 xci 重复 push 进 ips
    const request = generation, folder = ctx.folder();
    if (polling === request) return;
    polling = request;
    const current = () => request === generation && folder === ctx.folder();
    let changed = false;
    const invalidate = () => { changed = true; ctx.markResultsStale(); };
    try {
      await pollOnce(current, invalidate);
    } finally {
      if (polling === request) polling = undefined;
      if (current() && changed) ctx.onFilesChanged();
    }
  }

  async function pollOnce(current: () => boolean, invalidate: () => void): Promise<void> {
    if (!ctx.folder() || document.hidden) return;
    const files = [...ctx.contents.keys()];
    if (files.length > 0) {
      let states: (number | null)[];
      try {
        states = await fileStates(files);
      } catch {
        return;
      }
      if (!current() || states.length !== files.length) return;
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const cached = ctx.contents.get(file);
        if (!cached) continue;
        const mtime = states[i];
        if (mtime !== null) missingFiles.delete(file);
        if (mtime === cached.mtime) {
          if (reloadIssues.delete(file)) publishIssues();
          continue;
        }
        if (mtime === null) {
          if (reloadIssues.delete(file)) publishIssues();
          if (!missingFiles.has(file) || !ctx.tabs.some(t => t.findTab(file))) {
            missingFiles.add(file);
            handleExternalDelete(file, invalidate);
          }
          continue;
        }
        try {
          const fresh = await readFile(file);
          if (!current()) return;
          // 保存或另一轮重载已替换基准时，当前读盘结果不再有回填权。
          if (ctx.contents.get(file) !== cached || ctx.tabs.some(t => t.isSaving(file))) continue;
          if (reloadIssues.delete(file)) publishIssues();
          if (ctx.structures.has(file) && isGeneratedNetlist(file, fresh.content)) {
            excludedNetlists.set(file, fresh.mtime);
            ctx.contents.delete(file); ctx.structures.delete(file);
            for (const tabs of ctx.tabs) tabs.markExternalChanged(file, true);
            invalidate(); ctx.rebuildIndex(); ctx.renderTree();
            continue;
          }
          if (fresh.content !== cached.content) invalidate();
          const openTabs = ctx.tabs.filter((t) => t.findTab(file));
          const anyDirty = openTabs.some((t) => t.findTab(file)!.dirty);
          if (openTabs.length > 0 && !anyDirty) {
            // 静默重载：onFileReloaded 事件会同步缓存与结构；共享 model 的组逐个刷新标签状态
            for (const t of openTabs) {
              t.reloadFromDisk(file, fresh.content, fresh.encoding, fresh.mtime);
            }
            ctx.hint(`${file.split("/").pop() ?? file} 已被外部修改，已重新加载`);
          } else {
            cached.content = fresh.content;
            cached.encoding = fresh.encoding;
            cached.mtime = fresh.mtime;
            for (const t of openTabs) t.markExternalChanged(file, true);
            ctx.updateStructure(file, fresh.content);
          }
        } catch (e) {
          if (!current()) return;
          const reason = `磁盘更新读取失败，内置检查沿用已载入内容：${String(e)}`;
          if (reloadIssues.get(file)?.reason !== reason) {
            reloadIssues.set(file, { file, reason });
            publishIssues();
          }
          console.error("reload failed:", file, e);
          ctx.hint(`未能更新 ${file}：${String(e)}`);
        }
      }
    }
    watchPollCount += 1;
    if (watchPollCount % 4 === 1) await rescanFolderDiff(current, invalidate);
  }

  /** 文件在磁盘被删除：打开中的标签保留缓冲区并打警示徽章，未打开的从索引移除。 */
  function handleExternalDelete(file: string, invalidate: () => void): void {
    invalidate();
    const openTabs = ctx.tabs.filter((t) => t.findTab(file));
    if (openTabs.length > 0) {
      for (const t of openTabs) t.markExternalChanged(file, true);
      return;
    }
    ctx.contents.delete(file);
    ctx.structures.delete(file);
    ctx.rebuildIndex();
    ctx.renderTree();
  }

  /** 目录级 diff：新增 HDL/xci 纳入索引，删除的 xci 移除。 */
  async function rescanFolderDiff(current: () => boolean, invalidate: () => void): Promise<void> {
    let scan;
    try {
      scan = await scanFolder(ctx.folder());
    } catch {
      return;
    }
    if (!current()) return;
    const issues = [...scan.issues ?? []];
    if (scan.issues?.length) ctx.hint(`部分目录未扫描：${scan.issues[0].file}（${scan.issues[0].reason}）`);
    const { hdl, con: userCon, isIpGenerated } = projectFiles(scan);
    let changed = false;
    for (const file of ctx.contents.keys()) {
      if (!isIpGenerated(file) && !isGeneratedNetlist(file)) continue;
      ctx.contents.delete(file);
      ctx.structures.delete(file);
      changed = true;
    }
    const hdlSet = new Set(hdl);
    for (const file of excludedNetlists.keys()) if (!hdlSet.has(file)) excludedNetlists.delete(file);
    const excluded = [...excludedNetlists.keys()];
    if (excluded.length) {
      let states: (number | null)[] = [];
      try { states = await fileStates(excluded); } catch { /* 无法确认版本时重新读取 */ }
      if (!current()) return;
      excluded.forEach((file, i) => { if (states[i] !== excludedNetlists.get(file)) excludedNetlists.delete(file); });
    }
    for (const file of hdl) {
      if (ctx.structures.has(indexedFilePath(ctx.structures, file)) || excludedNetlists.has(file)) continue;
      try {
        const { content, encoding, mtime } = await readFile(file);
        if (!current()) return;
        if (isGeneratedNetlist(file, content)) { excludedNetlists.set(file, mtime); continue; }
        const structure = scanStructure(content, file);
        ctx.contents.set(file, { content, encoding, mtime });
        ctx.structures.set(file, structure);
        changed = true;
      } catch (e) {
        if (!current()) return;
        console.error("read failed:", file, e);
        issues.push({ file, reason: String(e), hdl: true });
        ctx.hint(`文件未载入 ${file}：${String(e)}`);
      }
    }
    const knownXci = new Set(ctx.ips().map((i) => i.file));
    for (const file of scan.xci) {
      if (knownXci.has(file)) continue;
      try {
        const { content } = await readFile(file);
        if (!current()) return;
        ctx.ips().push(parseXci(content, file));
        changed = true;
      } catch (e) {
        if (!current()) return;
        issues.push({ file, reason: String(e) });
        console.error("xci parse failed:", file, e);
      }
    }
    const xciSet = new Set(scan.xci);
    const before = ctx.ips().length;
    ctx.setIps(ctx.ips().filter((i) => xciSet.has(i.file)));
    if (ctx.ips().length !== before) changed = true;
    // 约束文件增删：新增的读入缓存，删除的从缓存移除（IP 生成目录的约束不纳入）
    for (const file of userCon) {
      if (ctx.contents.has(file)) continue;
      try {
        const { content, encoding, mtime } = await readFile(file);
        if (!current()) return;
        ctx.contents.set(file, { content, encoding, mtime });
      } catch (e) {
        if (!current()) return;
        issues.push({ file, reason: String(e) });
        console.error("read failed:", file, e);
      }
    }
    scanIssues = issues;
    for (const file of reloadIssues.keys()) if (!ctx.contents.has(file)) reloadIssues.delete(file);
    publishIssues();
    const conSet = new Set(userCon);
    for (const file of ctx.constraints()) {
      if (!conSet.has(file) && !ctx.tabs.some((t) => t.findTab(file))) ctx.contents.delete(file);
    }
    if (
      userCon.length !== ctx.constraints().length ||
      userCon.some((f, i) => ctx.constraints()[i] !== f)
    ) {
      ctx.setConstraints(userCon);
      changed = true;
    }
    if (changed) {
      invalidate();
      ctx.rebuildIndex();
      ctx.renderTree();
    }
  }

  return { start, stop };
}
