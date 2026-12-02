// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { SearchPanel } from "../src/ui/search";

it("输入框与命中行只接管普通方向键，结果区 Esc 收起，新查询立即清除旧结果提示", async () => {
  const root = document.createElement("section");
  document.body.append(root);
  const onClose = vi.fn();
  const panel = new SearchPanel(root, { onClose, onOpen: vi.fn(), displayPath: path => path,
    onSearch: () => [{ file: "top.v", matches: [{ line: 1, column: 1, length: 1, text: "a" }] }] });
  const input = root.querySelector("input")!;
  const press = (key: string, options: KeyboardEventInit = {}) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  try {
    panel.searchAll("a");
    await vi.waitFor(() => expect(root.querySelector(".search-match")).not.toBeNull());
    const row = root.querySelector<HTMLButtonElement>(".search-match")!;
    for (const options of [{shiftKey:true}, {ctrlKey:true}, {metaKey:true}, {altKey:true}, {isComposing:true}, {keyCode:229}]) {
      input.focus();
      expect(press("ArrowDown", options)).toBe(true);
      expect(document.activeElement).toBe(input);
      row.focus();
      expect(press("ArrowUp", options)).toBe(true);
      expect(document.activeElement).toBe(row);
      press("Escape", options);
    }
    expect(onClose).not.toHaveBeenCalled();
    press("Escape");
    expect(onClose).toHaveBeenCalledOnce();
    panel.markStale();
    const stale = root.querySelector<HTMLElement>(".result-stale")!;
    expect(stale.hidden).toBe(false);
    input.value = "b";
    input.dispatchEvent(new Event("input"));
    expect(stale.hidden).toBe(true);
  } finally { panel.cancel(); root.remove(); }
});

it("方向键跨分页和文件移动焦点，首条向上返回输入，输入法和待搜状态保留焦点", async () => {
  const root = document.createElement("section");
  document.body.append(root);
  const onOpen = vi.fn();
  const matches = Array.from({length:101}, (_, i) => ({line:i+1, column:1, length:1, text:"x"}));
  const panel = new SearchPanel(root, {onSearch: () => [{file:"a.v", matches}, {file:"b.v", matches:matches.slice(0,1)}], onOpen, displayPath: file => file});
  const input = root.querySelector("input")!;
  const press = (key: string, isComposing = false) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {key, isComposing, bubbles:true, cancelable:true}));
  try {
    panel.searchAll("x");
    press("ArrowDown"); expect(document.activeElement).toBe(input);
    await vi.waitFor(() => expect(root.querySelector(".search-match")).not.toBeNull());
    press("ArrowDown", true); expect(document.activeElement).toBe(input);
    press("ArrowDown"); expect(document.activeElement).toBe(root.querySelector(".search-match"));
    press("ArrowUp"); expect(document.activeElement).toBe(input);
    root.querySelectorAll<HTMLButtonElement>(".search-match")[99].focus();
    press("ArrowDown"); expect(document.activeElement?.textContent).toBe("101x");
    press("ArrowDown"); expect(document.activeElement?.parentElement?.textContent).toContain("b.v");
    expect(onOpen).not.toHaveBeenCalled();
    (document.activeElement as HTMLButtonElement).click();
    expect(onOpen).toHaveBeenCalledWith("b.v",1,1,1);
    input.focus(); input.dispatchEvent(new Event("input"));
    press("ArrowDown"); expect(document.activeElement).toBe(input);
  } finally { panel.cancel(); root.remove(); }
});

it("收起与 Escape 不清除查询结果，搜索命中可键盘聚焦并跳转", async () => {
  const root = document.createElement("section"), onClose = vi.fn(), onOpen = vi.fn();
  const panel = new SearchPanel(root, { onClose, onOpen, displayPath: file => file, onSearch: () => [{ file: "top.v", matches: [{ line: 3, text: "wire clk;", column: 6, length: 3 }] }] });
  panel.searchAll("clk");
  await vi.waitFor(() => expect(root.querySelectorAll(".search-match")).toHaveLength(1));
  const input = root.querySelector<HTMLInputElement>("input")!;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); expect(onClose).toHaveBeenCalledOnce(); expect(input.value).toBe("clk");
  expect(root.querySelectorAll(".search-match")).toHaveLength(1);
  root.querySelector<HTMLButtonElement>(".search-match")!.click(); expect(onOpen).toHaveBeenCalledWith("top.v", 3, 6, 3);
  expect(root.querySelector(".search-match")?.tagName).toBe("BUTTON");
});

it("旧查询迟到和取消后的结果不能覆盖新查询，错误可恢复", async () => {
  let finish!: (value: []) => void;
  const onCancel = vi.fn(), root = document.createElement("section");
  const onSearch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce([{ file: "b.v", matches: [{ line: 1, column: 1, length: 3, text: "new", highlights: [{ index: 0, length: 3 }] }] }])
    .mockRejectedValueOnce(new Error("搜索超时"))
    .mockResolvedValueOnce([]);
  const panel = new SearchPanel(root, { onSearch, onCancel, onOpen: vi.fn(), displayPath: path => path });
  panel.searchAll("old"); panel.searchAll("new");
  await vi.waitFor(() => expect(root.querySelector("mark")?.textContent).toBe("new"));
  finish([]); await Promise.resolve();
  expect(root.querySelector("mark")?.textContent).toBe("new");
  await panel.run(); expect(root.textContent).toContain("搜索超时");
  await panel.run(); expect(root.textContent).toContain("无结果");
  expect(onCancel).toHaveBeenCalled();
});

it("清空工程取消尚未返回的搜索且不回填旧结果", async () => {
  let finish!: (value: []) => void;
  const root = document.createElement("section"), cancel = vi.fn();
  const panel = new SearchPanel(root, { onSearch: () => new Promise(resolve => { finish = resolve; }), onCancel: cancel, onOpen: vi.fn(), displayPath: path => path });
  panel.searchAll("clk"); panel.clear(); finish([]); await Promise.resolve();
  expect(root.querySelector(".search-count")?.textContent).toBe("");
  expect(root.querySelector<HTMLInputElement>("input")!.value).toBe("");
});

it("查引用重置手工匹配选项，源码变化提示可刷新且保留查询", () => {
  const root = document.createElement("section"), onSearch = vi.fn(() => []);
  const panel = new SearchPanel(root, { onOpen: vi.fn(), displayPath: file => file, onSearch });
  root.querySelector<HTMLButtonElement>('[title="正则表达式"]')!.click();
  root.querySelector<HTMLButtonElement>('[title="区分大小写"]')!.click();
  panel.searchAll("CLK", false);
  expect(onSearch).toHaveBeenLastCalledWith("CLK", { wholeWord: true, useRegex: false, caseSensitive: false });
  expect(root.querySelector(".search-scope")?.textContent).toContain("整词文本匹配，不代表语义引用");
  expect(root.querySelector(".search-scope")?.textContent).toContain("已纳入工程的文件 · 含未保存内容");
  expect(root.querySelector('[title="整词匹配"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(root.querySelector('[title="区分大小写"]')?.getAttribute("aria-pressed")).toBe("false");
  panel.markStale();
  const refresh = root.querySelector<HTMLButtonElement>(".result-stale")!;
  expect(refresh.hidden).toBe(false); refresh.click(); expect(refresh.hidden).toBe(true);
  expect(root.querySelector<HTMLInputElement>("input")!.value).toBe("CLK");
  panel.searchAll("clk", true);
  expect(onSearch).toHaveBeenLastCalledWith("clk", { wholeWord: true, useRegex: false, caseSensitive: true });
});

it("零结果说明搜索范围，切换正则同步匹配方式与可访问状态", async () => {
  const root = document.createElement("section");
  const panel = new SearchPanel(root, { onOpen: vi.fn(), displayPath: file => file, onSearch: () => [] });
  panel.searchAll("missing");
  await vi.waitFor(() => expect(root.querySelector(".search-count")?.textContent).toContain("不包含工程外及被排除文件"));
  root.querySelector<HTMLButtonElement>('[title="正则表达式"]')!.click();
  expect(root.querySelector(".search-scope")?.textContent).toContain("正则文本匹配");
  expect(root.querySelector('[title="正则表达式"]')?.getAttribute("aria-pressed")).toBe("true");
});

it("大文件搜索结果按百条创建，高亮和定位随批次保留", async () => {
  const root = document.createElement("section"), onOpen = vi.fn();
  const highlights = Array.from({ length: 200 }, (_, index) => ({ index: index * 10, length: 1 }));
  const matches = Array.from({ length: 250 }, (_, index) => ({ line: index + 1, column: 1, length: 1, text: "a".repeat(2000), highlights }));
  const panel = new SearchPanel(root, { onSearch: () => [{ file: "large.v", matches }], onOpen, displayPath: file => file });
  panel.searchAll("a");
  await vi.waitFor(() => expect(root.querySelectorAll(".search-match")).toHaveLength(100));
  expect(root.querySelectorAll("mark")).toHaveLength(20000);
  expect(root.querySelector(".search-count")!.textContent).toContain("250 个命中行");
  root.querySelector<HTMLButtonElement>(".search-load-more")!.click();
  expect(root.querySelectorAll(".search-match")).toHaveLength(200);
  expect(root.querySelectorAll("mark")).toHaveLength(40000);
  root.querySelector<HTMLButtonElement>(".search-load-more")!.click();
  expect(root.querySelectorAll(".search-match")).toHaveLength(250);
  expect(root.querySelectorAll("mark")).toHaveLength(50000);
  expect(root.querySelector(".search-load-more")).toBeNull();
  root.querySelectorAll<HTMLButtonElement>(".search-match")[249].click();
  expect(onOpen).toHaveBeenCalledWith("large.v", 250, 1, 1);
});
