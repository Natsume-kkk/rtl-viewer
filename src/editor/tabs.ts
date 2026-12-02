import { monaco, langForFile } from "./monaco";
import { sharedModelStore } from "./model-store";
import { readFile, writeFile, saveFileDialog, fileStates, showInFolder, normalizePath } from "../ipc";
import { appAlert, appConfirm, choiceDialog } from "../ui/dialog";
import { setIcon } from "../ui/icons";
import { fileDirname, filePathMenuItems, showCtxMenu, type MenuItem } from "../ui/menu";
import type { NewFileType } from "../ui/new-file";
import { filePathKey, sameFilePath } from "../file-path";

export interface Tab {
  /** 磁盘路径；未命名新文件为空字符串 */
  path: string;
  title: string;
  /** 新建时记录来源目录，首次保存不因切换标签而改变建议位置。 */
  suggestedPath?: string;
  model: monaco.editor.ITextModel;
  /** model 的 uri 字符串，共享 model 存储的键 */
  uriKey: string;
  encoding: string;
  dirty: boolean;
  /** 载入/上次保存时的磁盘 mtime，用于外部变更检测；0 表示未知 */
  mtime: number;
  /** 磁盘已被外部修改（脏标签上的警示徽章） */
  externalChanged: boolean;
  element: HTMLLIElement;
  /** model 内容变化监听器，close/迁移 model 时必须 dispose，否则关闭后仍挂在共享 model 上 */
  contentListener?: monaco.IDisposable;
}

/**
 * 共享 model 存储（按 uri 引用计数）：分屏两侧打开同一文件时共用同一 model，
 * 编辑实时互通，避免双 model 内容分裂。
 */
const modelStore = sharedModelStore(monaco.editor);

// 模块级计数：分屏各编辑组各持一个 TabManager，实例字段会让两组都从 untitled-1 开始，
// uriKey 相同导致误共享 model，两组新建文件内容互相串扰
let untitledSeq = 0;

function acquireModel(uri: monaco.Uri, content: string, lang: string): monaco.editor.ITextModel {
  return modelStore.acquire(uri, content, lang);
}

function releaseModel(uriKey: string): void {
  modelStore.release(uriKey);
}

export interface TabEvents {
  /** 活动标签变化（含编码、语言，用于状态栏刷新） */
  onActiveChange(): void;
  /** 文件从磁盘读取/写回后回调（用于刷新解析缓存与层级树） */
  onFileReloaded(path: string, content: string, encoding: string, mtime: number): void;
  onFileSaved(path: string, content: string, encoding: string, mtime: number): void;
  onFileDiscarded?(path: string): void;
  /** 标签右键菜单的附加项（移动／克隆），插在关闭项之后。 */
  tabMenuExtra?(tab: Tab): MenuItem[];
}

export class TabManager {
  /** 所有实例（分屏各编辑组一个），用于跨组同步同路径标签状态 */
  private static managers = new Set<TabManager>();
  private static writes = new Map<string, Promise<boolean>>();
  private static savingModels = new Map<monaco.editor.ITextModel, Promise<boolean>>();
  private static saveRevisions = new WeakMap<monaco.editor.ITextModel, object>();

  private editor: monaco.editor.IStandaloneCodeEditor;
  private barEl: HTMLElement;
  private events: TabEvents;
  private tabs: Tab[] = [];
  private active: Tab | null = null;
  private openGeneration = 0;
  private openRequest = 0;
  /** 打开中的每个标签的视图状态（光标、滚动位置） */
  private viewStates = new Map<monaco.editor.ITextModel, monaco.editor.ICodeEditorViewState | null>();

  constructor(editor: monaco.editor.IStandaloneCodeEditor, barEl: HTMLElement, events: TabEvents) {
    this.editor = editor;
    this.barEl = barEl;
    this.events = events;
    TabManager.managers.add(this);
  }

  get activeTab(): Tab | null {
    return this.active;
  }

  get count(): number {
    return this.tabs.length;
  }

  get allTabs(): readonly Tab[] {
    return this.tabs;
  }

  tabAt(element: Element): Tab | undefined {
    return this.tabs.find(tab => tab.element.contains(element));
  }

  /** 调整标签顺序；before 为空时放到末尾。 */
  reorder(tab: Tab, before?: Tab): void {
    if (!this.tabs.includes(tab) || tab === before) return;
    this.tabs.splice(this.tabs.indexOf(tab), 1);
    const index = before ? this.tabs.indexOf(before) : this.tabs.length;
    this.tabs.splice(index < 0 ? this.tabs.length : index, 0, tab);
    this.barEl.insertBefore(tab.element, before?.element ?? null);
  }

  /** 先取得目标模型引用再移除原标签，不读盘、不确认丢弃、不重建撤销栈。 */
  async transfer(tab: Tab, target: TabManager, clone: boolean, before?: Tab): Promise<boolean> {
    if (target === this) { this.reorder(tab, before); return true; }
    let pending: Promise<boolean> | undefined;
    while ((pending = TabManager.savingModels.get(tab.model))) if (!(await pending)) return false;
    if (!this.tabs.includes(tab)) return false;
    const state = this.active === tab ? this.editor.saveViewState() : this.viewStates.get(tab.model);
    let peer = target.tabs.find(other => other.model === tab.model);
    if (!peer) {
      peer = target.createTab(tab.path, tab.title, tab.model.getValue(), tab.encoding, tab.mtime);
      peer.suggestedPath = tab.suggestedPath;
      if (state) target.editor.restoreViewState(state);
    } else {
      target.activate(peer);
    }
    if (before) target.reorder(peer, before);
    if (!clone) this.removeTab(tab);
    target.editor.focus();
    return true;
  }

  /** 按标签栏顺序循环切换，沿用激活时的光标和滚动位置恢复。 */
  cycleTab(delta: number): void {
    if (!this.tabs.length) return;
    const index = this.active ? this.tabs.indexOf(this.active) : 0;
    this.activate(this.tabs[((index + delta) % this.tabs.length + this.tabs.length) % this.tabs.length]);
    this.editor.focus();
  }

  findTab(path: string): Tab | undefined {
    return this.tabs.find((t) => sameFilePath(t.path, path));
  }

  isSaving(path: string): boolean {
    return TabManager.writes.has(filePathKey(path));
  }

  /** 打开磁盘文件（已打开则聚焦）。dirty 标签不覆盖磁盘内容。 */
  async openFile(path: string, line?: number): Promise<void> {
    const generation = this.openGeneration;
    const request = ++this.openRequest;
    const existing = this.findTab(path);
    if (existing) {
      this.activate(existing);
      if (line !== undefined) this.reveal(line);
      return;
    }
    let file;
    try {
      file = await readFile(path);
    } catch (e) {
      if (generation !== this.openGeneration || request !== this.openRequest) return;
      await appAlert(`打开失败：${String(e)}`);
      return;
    }
    if (generation !== this.openGeneration || request !== this.openRequest) return;
    const pending = TabManager.writes.get(filePathKey(path));
    if (pending) {
      await pending;
      if (generation === this.openGeneration && request === this.openRequest) await this.openFile(path, line);
      return;
    }
    const { content, encoding, mtime } = file;
    // 读取期间另一请求或扫描缓存可能已打开此路径，保留现有共享缓冲区。
    if (this.findTab(path)) {
      await this.openContent(path, content, encoding, mtime, line);
      return;
    }
    this.createTab(path, basename(path), content, encoding, mtime, line);
    this.events.onFileReloaded(path, content, encoding, mtime);
  }

  /** 缓存可直接打开；目标正在保存时等待迁移，再读取落盘结果。 */
  async openContent(path: string, content: string, encoding: string, mtime: number, line?: number): Promise<void> {
    const generation = this.openGeneration, request = ++this.openRequest;
    const pending = TabManager.writes.get(filePathKey(path));
    if (pending) {
      await pending;
      if (generation === this.openGeneration && request === this.openRequest) await this.openFile(path, line);
      return;
    }
    const existing = this.findTab(path);
    if (existing) {
      this.activate(existing);
      if (line !== undefined) this.reveal(line);
      return;
    }
    this.createTab(path, basename(path), content, encoding, mtime, line);
  }

  newFile(extension: NewFileType = "v", projectFolder = ""): void {
    const source = this.active?.path || this.active?.suggestedPath;
    const directory = source ? fileDirname(source) : projectFolder;
    untitledSeq += 1;
    const title = `untitled-${untitledSeq}.${extension}`;
    this.createTab("", title, "", "utf8", 0);
    this.active!.suggestedPath = directory ? `${directory.replace(/[\\/]$/, "")}/${title}` : undefined;
  }

  /** 显式重新加载当前文件，沿用当前编码；确认或读取失败时保留缓冲区。 */
  async reload(): Promise<boolean> {
    const tab = this.active;
    if (!tab?.path) return false;
    const model = tab.model;
    const version = model.getVersionId();
    const revision = TabManager.saveRevisions.get(model);
    if (tab.dirty && !(await appConfirm("当前文件有未保存的修改。", "放弃修改并重新加载", 1))) return false;
    const views = [...TabManager.managers].filter(manager => manager.editor.getModel() === model)
      .map(manager => ({ manager, state: manager.editor.saveViewState() }));
    try {
      const { content, encoding, mtime } = await readFile(tab.path, tab.encoding);
      if (!this.tabs.includes(tab) || tab.model !== model || model.isDisposed() || model.getVersionId() !== version ||
          TabManager.savingModels.has(model) || TabManager.saveRevisions.get(model) !== revision) {
        await appAlert("重新加载已停止：文件已关闭或缓冲区在读取期间发生变化，请重新操作。");
        return false;
      }
      model.setValue(content);
      tab.encoding = encoding;
      tab.mtime = mtime;
      tab.dirty = false;
      tab.externalChanged = false;
      this.renderTab(tab);
      this.syncPeers(tab);
      for (const { manager, state } of views) if (state && manager.editor.getModel() === model) manager.editor.restoreViewState(state);
      this.events.onFileReloaded(tab.path, content, encoding, mtime);
      this.events.onActiveChange();
      return true;
    } catch (e) {
      await appAlert(`重新加载失败：${String(e)}`);
      return false;
    }
  }

  /** 以指定编码重新读取当前文件并替换内容。 */
  async reopenWithEncoding(encoding: string): Promise<void> {
    const tab = this.active;
    if (!tab?.path) return;
    const model = tab.model;
    const version = model.getVersionId();
    const revision = TabManager.saveRevisions.get(model);
    if (tab.dirty && !(await appConfirm("当前文件有未保存的修改。要以所选编码重新打开吗？", "放弃修改并重新加载", 1))) {
      return;
    }
    try {
      const { content, mtime } = await readFile(tab.path, encoding);
      if (!this.tabs.includes(tab) || tab.model !== model || model.isDisposed()) return;
      if (model.getVersionId() !== version || TabManager.savingModels.has(model) || TabManager.saveRevisions.get(model) !== revision) {
        await appAlert("重新打开已停止：缓冲区在读取期间发生变化，请重新操作。");
        return;
      }
      model.setValue(content);
      tab.encoding = encoding;
      tab.mtime = mtime;
      tab.dirty = false;
      tab.externalChanged = false;
      this.renderTab(tab);
      this.events.onFileReloaded(tab.path, content, encoding, mtime);
      this.events.onActiveChange();
      this.syncPeers(tab);
    } catch (e) {
      await appAlert(`重新打开失败：${String(e)}`);
    }
  }

  /** 磁盘内容静默重载（外部变更、标签无未保存修改时）。返回是否执行。 */
  reloadFromDisk(path: string, content: string, encoding: string, mtime: number): boolean {
    const tab = this.findTab(path);
    if (!tab || tab.dirty || this.isSaving(path)) return false;
    const viewing = this.editor.getModel() === tab.model;
    const pos = viewing ? this.editor.getPosition() : null;
    tab.model.setValue(content);
    tab.encoding = encoding;
    tab.mtime = mtime;
    tab.dirty = false;
    tab.externalChanged = false;
    this.renderTab(tab);
    if (viewing && pos) this.editor.setPosition(pos);
    this.events.onFileReloaded(path, content, encoding, mtime);
    // setValue 触发的是共享 model 的监听器，对侧同路径标签会被误标脏，同步修正
    this.syncPeers(tab);
    return true;
  }

  /** 设置/清除「磁盘已变更」徽章。 */
  markExternalChanged(path: string, changed: boolean): void {
    const tab = this.findTab(path);
    if (!tab || tab.externalChanged === changed) return;
    tab.externalChanged = changed;
    this.renderTab(tab);
  }

  /** 修改当前标签的保存编码（不动磁盘）。 */
  setSaveEncoding(encoding: string): void {
    const tab = this.active;
    if (!tab || tab.encoding === encoding) return;
    tab.encoding = encoding;
    tab.dirty = true;
    TabManager.saveRevisions.set(tab.model, {});
    this.renderTab(tab);
    this.syncPeers(tab);
    this.events.onActiveChange();
  }

  async save(): Promise<boolean> {
    const tab = this.active;
    if (!tab) return false;
    return this.saveTab(tab);
  }

  /** 全部保存按共享缓冲区去重；失败或取消时停止后续保存并保留标签。 */
  static async saveGroups(managers: TabManager[]): Promise<boolean> {
    const saved = new Set<monaco.editor.ITextModel>();
    for (const manager of managers) for (const tab of [...manager.tabs]) {
      if (!tab.dirty || saved.has(tab.model)) continue;
      saved.add(tab.model);
      if (!(await manager.saveTab(tab))) return false;
    }
    return true;
  }

  private saveTab(tab: Tab, closing = false): Promise<boolean> {
    return tab.path ? this.doWrite(tab, tab.path, closing) : this.saveTabAs(tab);
  }

  async saveAs(): Promise<boolean> {
    const tab = this.active;
    if (!tab) return false;
    return this.saveTabAs(tab);
  }

  private async saveTabAs(tab: Tab): Promise<boolean> {
    const selected = await saveFileDialog(tab.path || tab.suggestedPath || tab.title);
    if (!selected) return false;
    const target = sameFilePath(selected, tab.path) ? tab.path : normalizePath(selected);
    // 不允许另存为覆盖任何已打开的其他缓冲区（包括分屏和未保存修改）。
    const occupied = [...TabManager.managers].some(manager => manager.tabs.some(other =>
      other !== tab && sameFilePath(other.path, target) && other.model !== tab.model));
    if (occupied) {
      await appAlert("另存为失败：目标文件已在编辑器中打开，请先关闭该文件或选择其他路径。");
      return false;
    }
    return this.doWrite(tab, target);
  }

  private migrateModel(tab: Tab, target: string): void {
    // Monaco 不允许改 model.uri：用新 uri 重建 model 并迁移内容。
    // 否则 uriKey 停留在 inmemory:///，另一组按新路径打开会建第二个 model，两组内容分裂。
    const oldKey = tab.uriKey;
    const oldModel = tab.model;
    const state = this.active === tab ? this.editor.saveViewState() : this.viewStates.get(oldModel) ?? null;
    const uri = monaco.Uri.file(target);
    const uriKey = uri.toString();
    const newModel = acquireModel(uri, oldModel.getValue(), langForFile(target));
    tab.path = target;
    tab.title = basename(target);
    tab.model = newModel;
    tab.uriKey = uriKey;
    this.watchContent(tab, newModel);
    this.viewStates.set(newModel, state);
    this.viewStates.delete(oldModel);
    if (this.active === tab) {
      this.editor.setModel(newModel);
      if (state) this.editor.restoreViewState(state);
    }
    // 放在 editor 切走之后：refs 归零会 dispose 旧 model（撤销栈随之丢弃，可接受）
    releaseModel(oldKey);
    this.renderTab(tab);
    TabManager.refreshNames();
    this.events.onActiveChange();
  }

  /** 全部确认和保存成功后才关闭任何标签；共享缓冲区仍有其他视图时不提示丢弃。 */
  private static async confirmClose(selections: { manager: TabManager; tabs: Tab[] }[]): Promise<boolean> {
    const models = new Set(selections.flatMap(s => s.tabs.map(tab => tab.model)));
    for (const model of models) {
      let pending: Promise<boolean> | undefined;
      while ((pending = TabManager.savingModels.get(model))) {
        if (!(await pending)) {
          // 更晚的保存仍在队列中时，以最后一次保存的结果为准。
          if (!TabManager.savingModels.has(model) || TabManager.savingModels.get(model) === pending) return false;
        }
      }
    }
    const closing = new Set(selections.flatMap(s => s.tabs));
    const remainingModels = new Set([...TabManager.managers].flatMap(m => m.tabs.filter(t => !closing.has(t)).map(t => t.model)));
    const dirty = new Map<monaco.editor.ITextModel, { manager: TabManager; tab: Tab }>();
    for (const { manager, tabs } of selections) for (const tab of tabs) {
      if (tab.dirty && !remainingModels.has(tab.model)) dirty.set(tab.model, { manager, tab });
    }
    if (!dirty.size) return true;
    const choice = await choiceDialog(`${dirty.size} 个文件有未保存的修改：\n${[...dirty.values()].map(({ tab }) => tab.path || tab.title).join("\n")}`, ["保存并关闭", "不保存", "取消"], 2);
    if (choice === 1) return true;
    if (choice !== 0) return false;
    for (const { manager, tab } of dirty.values()) if (!(await manager.saveTab(tab, true))) return false;
    // 保存期间原本干净的标签也可能被编辑；重新检查全部关闭对象及当前共享视图。
    const retainedModels = new Set([...TabManager.managers].flatMap(m => m.tabs.filter(t => !closing.has(t)).map(t => t.model)));
    return selections.every(({ manager, tabs }) => tabs.every(tab =>
      !manager.tabs.includes(tab) || !tab.dirty || retainedModels.has(tab.model)));
  }

  static confirmExit(managers: TabManager[]): Promise<boolean> {
    return TabManager.confirmClose(managers.map(manager => ({ manager, tabs: [...manager.tabs] })));
  }

  static async closeGroups(managers: TabManager[]): Promise<boolean> {
    const selections = managers.map(manager => ({ manager, tabs: [...manager.tabs] }));
    if (!(await TabManager.confirmClose(selections))) return false;
    for (const manager of managers) manager.openGeneration++;
    for (const { manager, tabs } of selections) for (const tab of tabs) manager.removeTab(tab);
    return true;
  }

  private async closeTabs(tabs: Tab[]): Promise<boolean> {
    if (!(await TabManager.confirmClose([{ manager: this, tabs }]))) return false;
    for (const tab of tabs) this.removeTab(tab);
    return true;
  }

  close(tab: Tab): Promise<boolean> {
    return this.closeTabs(this.tabs.includes(tab) ? [tab] : []);
  }

  private removeTab(tab: Tab): void {
    const idx = this.tabs.indexOf(tab);
    if (idx < 0) return; // 标签已被关闭（双击关闭按钮等重复触发），splice(-1) 会误删末尾标签
    this.tabs.splice(idx, 1);
    tab.element.remove();
    tab.contentListener?.dispose();
    this.viewStates.delete(tab.model);
    releaseModel(tab.uriKey);
    if (this.active === tab) {
      this.active = null;
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
      if (next) this.activate(next);
      else {
        this.editor.setModel(null);
        this.events.onActiveChange();
      }
    }
    TabManager.refreshNames();
    if (tab.path && tab.dirty && ![...TabManager.managers].some(manager => manager.tabs.some(other => other.model === tab.model))) {
      this.events.onFileDiscarded?.(tab.path);
    }
  }

  async closeAll(): Promise<boolean> {
    const closed = await this.closeTabs([...this.tabs]);
    if (closed) this.openGeneration++;
    return closed;
  }

  /** 关闭除 tab 外的所有标签（脏标签逐个确认）。 */
  closeOthers(tab: Tab): Promise<boolean> {
    return this.closeTabs(this.tabs.filter(t => t !== tab));
  }

  /** 关闭 tab 右侧的所有标签（脏标签逐个确认）。 */
  closeRight(tab: Tab): Promise<boolean> {
    const idx = this.tabs.indexOf(tab);
    return this.closeTabs(idx < 0 ? [] : this.tabs.slice(idx + 1));
  }

  private showTabMenu(tab: Tab, x: number, y: number): void {
    const items: MenuItem[] = [
      { label: "关闭", action: () => void this.close(tab) },
      { label: "关闭其他", action: () => void this.closeOthers(tab) },
      { label: "关闭右侧", action: () => void this.closeRight(tab) },
    ];
    items.push(...(this.events.tabMenuExtra?.(tab) ?? []));
    if (tab.path) {
      items.push(...filePathMenuItems(tab.path, (p) => void showInFolder(p)));
    }
    showCtxMenu(x, y, items);
  }

  /** 保存/重打开后同步其他组同路径标签的状态（共享 model，脏标记需一致）。 */
  private syncPeers(tab: Tab): void {
    for (const m of TabManager.managers) {
      if (m === this) continue;
      const peer = m.tabs.find(other => other.model === tab.model);
      if (!peer) continue;
      peer.dirty = tab.dirty;
      peer.encoding = tab.encoding;
      peer.mtime = tab.mtime;
      peer.externalChanged = tab.externalChanged;
      m.renderTab(peer);
    }
  }

  private doWrite(tab: Tab, path: string, closing = false): Promise<boolean> {
    const key = filePathKey(path), model = tab.model;
    const previous = [TabManager.writes.get(key), TabManager.savingModels.get(model)].filter(p => p !== undefined);
    TabManager.saveRevisions.set(model, {});
    const pending = previous.length
      ? Promise.allSettled(previous).then(() => this.writeNow(tab, path, closing))
      : this.writeNow(tab, path, closing);
    TabManager.writes.set(key, pending);
    TabManager.savingModels.set(model, pending);
    const release = () => {
      if (TabManager.writes.get(key) === pending) TabManager.writes.delete(key);
      if (TabManager.savingModels.get(model) === pending) TabManager.savingModels.delete(model);
    };
    void pending.then(release, release);
    return pending;
  }

  private async writeNow(tab: Tab, path: string, closing: boolean): Promise<boolean> {
    if (!this.tabs.includes(tab) || tab.model.isDisposed()) return false;
    // 排队期间目标可能已被另一文档占用，写入前重新核对。
    if (!sameFilePath(path, tab.path) && [...TabManager.managers].some(manager =>
      manager.tabs.some(other => sameFilePath(other.path, path) && other.model !== tab.model))) {
      await appAlert("另存为失败：目标文件已在编辑器中打开，请先关闭该文件或选择其他路径。");
      return false;
    }
    const model = tab.model;
    const initialVersion = model.getVersionId();
    const alive = () => this.tabs.includes(tab) && tab.model === model && !model.isDisposed();
    // 保存前检测：磁盘 mtime 与载入时不一致说明外部已修改，禁止静默覆盖
    if (sameFilePath(path, tab.path) && tab.mtime) {
      let current: number | null | undefined;
      try {
        [current] = await fileStates([tab.path]);
      } catch (e) {
        // 无法确认磁盘状态时中止保存，避免静默覆盖外部修改
        await appAlert(`保存失败：无法读取磁盘状态（${String(e)}）`);
        return false;
      }
      if (!alive()) return false;
      if (current === undefined) {
        await appAlert("保存失败：未取得磁盘状态，请重新操作。");
        return false;
      }
      if (current === null) {
        if (await choiceDialog(`「${tab.title}」在磁盘上已不存在。`, ["重新创建并保存", "取消"], 1) !== 0) return false;
      } else if (current !== tab.mtime) {
        const choice = await choiceDialog(
          `「${tab.title}」在磁盘上已被外部修改。`,
          ["覆盖保存", "放弃修改并重新加载", "取消"],
          2,
        );
        if (choice === 1) {
          try {
            const { content, encoding, mtime } = await readFile(tab.path);
            if (!alive() || model.getVersionId() !== initialVersion) {
              await appAlert("重新加载已停止：文件已关闭或缓冲区在读取期间发生变化，请重新操作。");
              return false;
            }
            model.setValue(content);
            tab.encoding = encoding;
            tab.mtime = mtime;
            tab.dirty = false;
            tab.externalChanged = false;
            this.renderTab(tab);
            this.events.onFileReloaded(tab.path, content, encoding, mtime);
            this.events.onActiveChange();
            this.syncPeers(tab);
            return closing;
          } catch (e) {
            await appAlert(`重新加载失败：${String(e)}`);
          }
          return false;
        }
        if (choice !== 0) return false;
      }
    }
    if (!alive()) return false;
    const content = model.getValue(), encoding = tab.encoding, version = model.getVersionId();
    let mtime: number;
    try {
      mtime = await writeFile(path, content, encoding);
    } catch (e) {
      await appAlert(`保存失败：${String(e)}`);
      return false;
    }
    if (!alive()) return false;
    tab.dirty = model.getVersionId() !== version || tab.encoding !== encoding;
    tab.externalChanged = false;
    tab.mtime = mtime;
    this.renderTab(tab);
    this.events.onFileSaved(path, content, encoding, mtime);
    // 另存为只保存新路径，仍查看旧路径的分屏缓冲区保留未保存状态。
    if (sameFilePath(path, tab.path)) this.syncPeers(tab);
    else {
      // 写入成功后始终迁移；保存期间的新编辑只保留脏标记，不把文档留在旧路径。
      const peers = tab.path ? [] : [...TabManager.managers].flatMap(manager =>
        manager.tabs.filter(other => other !== tab && other.model === model).map(other => ({ manager, tab: other })));
      if (!tab.path) this.syncPeers(tab);
      this.migrateModel(tab, path);
      for (const peer of peers) peer.manager.migrateModel(peer.tab, path);
    }
    return !tab.dirty;
  }


  /** 在 model 上挂脏标记监听（先清旧监听，共享 model 关闭/迁移时不得残留）。 */
  private watchContent(tab: Tab, model: monaco.editor.ITextModel): void {
    tab.contentListener?.dispose();
    tab.contentListener = model.onDidChangeContent(() => {
      if (!tab.dirty) {
        tab.dirty = true;
        this.renderTab(tab);
      }
    });
  }

  private createTab(path: string, title: string, content: string, encoding: string, mtime: number, line?: number): Tab {
    const uri = path ? monaco.Uri.file(path) : monaco.Uri.parse(`inmemory:///${title}`);
    const uriKey = uri.toString();
    const peer = [...TabManager.managers].flatMap(manager => manager.tabs).find(tab => filePathKey(tab.uriKey) === filePathKey(uriKey));
    // 同一文档跨组共享 model；独立新建文件的 title 唯一，显式克隆沿用 title。
    const model = acquireModel(uri, content, langForFile(path || title));
    const tab: Tab = {
      path,
      title,
      model,
      uriKey,
      encoding: peer?.encoding ?? encoding,
      dirty: peer?.dirty ?? false,
      mtime: peer?.mtime ?? mtime,
      externalChanged: peer?.externalChanged ?? false,
      element: document.createElement("li"),
    };
    this.watchContent(tab, model);
    this.tabs.push(tab);
    this.renderTab(tab);
    tab.element.addEventListener("click", () => this.activate(tab));
    tab.element.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.showTabMenu(tab, e.clientX, e.clientY);
    });
    this.barEl.appendChild(tab.element);
    TabManager.refreshNames();
    this.activate(tab);
    if (line !== undefined) this.reveal(line);
    return tab;
  }

  private renderTab(tab: Tab): void {
    tab.element.textContent = "";
    tab.element.className = "tab";
    const fileIcon = document.createElement("span");
    fileIcon.className = "tab-file-icon";
    setIcon(fileIcon, "module");
    const label = document.createElement("span");
    label.className = "tab-label";
    if (tab.dirty) {
      const dirty = document.createElement("span");
      dirty.className = "dirty";
      dirty.textContent = "*";
      label.appendChild(dirty);
    }
    if (tab.externalChanged) {
      const ext = document.createElement("span");
      ext.className = "external";
      setIcon(ext, "warning");
      label.append(ext, document.createTextNode(" "));
    }
    const name = document.createElement("span");
    name.className = "tab-name";
    name.textContent = TabManager.displayTitle(tab);
    label.appendChild(name);
    label.title = `${tab.path || "未保存"}${tab.externalChanged ? "\n磁盘文件已被外部修改" : ""}`;
    const close = document.createElement("button");
    close.className = "tab-close";
    setIcon(close, "close");
    close.title = "关闭";
    close.setAttribute("aria-label", `关闭 ${name.textContent}`);
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.close(tab);
    });
    tab.element.append(fileIcon, label, close);
    if (this.active === tab) tab.element.classList.add("active");
  }

  /** 两侧同一路径只计一次；仅重名文件补上能区分彼此的最短目录后缀。 */
  private static displayTitle(tab: Tab): string {
    if (!tab.path) return tab.title;
    const path = tab.path.replace(/\\/g, "/");
    const others = [...TabManager.managers].flatMap(manager => manager.tabs)
      .filter(other => other.path && other.title.toLowerCase() === tab.title.toLowerCase())
      .map(other => other.path.replace(/\\/g, "/"))
      .filter(other => other.toLowerCase() !== path.toLowerCase());
    if (!others.length) return tab.title;
    const directory = path.split("/").slice(0, -1);
    const otherDirectories = others.map(other => other.split("/").slice(0, -1));
    for (let count = 1; count <= directory.length; count++) {
      const suffix = directory.slice(-count).join("/");
      if (otherDirectories.every(other => other.slice(-count).join("/").toLowerCase() !== suffix.toLowerCase())) {
        return `${tab.title} (${suffix})`;
      }
    }
    return `${tab.title} (${directory.join("/")})`;
  }

  /** 标签成员或路径改变时只更新文字，保留按钮、焦点和脏标记。 */
  private static refreshNames(): void {
    for (const manager of TabManager.managers) for (const tab of manager.tabs) {
      const title = TabManager.displayTitle(tab);
      const name = tab.element.querySelector(".tab-name");
      if (name) name.textContent = title;
      tab.element.querySelector(".tab-close")?.setAttribute("aria-label", `关闭 ${title}`);
    }
  }

  private activate(tab: Tab): void {
    this.openRequest++;
    if (this.active === tab) { this.editor.focus(); return; }
    if (this.active) {
      this.viewStates.set(this.active.model, this.editor.saveViewState());
      this.active.element.classList.remove("active");
    }
    this.active = tab;
    tab.element.classList.add("active");
    tab.element.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    this.editor.setModel(tab.model);
    const state = this.viewStates.get(tab.model);
    if (state) this.editor.restoreViewState(state);
    this.editor.focus();
    this.events.onActiveChange();
  }

  private reveal(line: number): void {
    this.editor.revealLineInCenter(line);
    this.editor.setPosition({ lineNumber: line, column: 1 });
    this.editor.focus();
  }
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}
