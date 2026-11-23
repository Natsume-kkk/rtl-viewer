import { filePathKey } from "../file-path";
import type { HdlLang, InstanceInfo, ModuleInfo } from "../parser";
import { isVendorPrimitive } from "./vendor-primitives";
import { ModuleIndex, bindModuleParts, moduleIdentity, selectModuleParts } from "./index";

export { isVendorPrimitive };

export type NodeKind = "module" | "ip" | "unresolved" | "primitive";

export interface InstanceSite {
  /** 例化它的父模块名 */
  parent: string;
  file: string;
  line: number;
}

/** 反向引用：工程内哪些模块在什么位置例化了指定模块（大小写不敏感）。 */
export function findInstancesOf(
  structures: Map<string, ModuleInfo[]>,
  moduleName: string,
): InstanceSite[] {
  const key = moduleName.toLowerCase();
  const sites: InstanceSite[] = [];
  for (const modules of structures.values()) {
    for (const m of modules) {
      for (const inst of m.instances) {
        if (inst.module.toLowerCase() === key) {
          sites.push({ parent: m.name, file: m.file, line: inst.line });
        }
      }
    }
  }
  return sites;
}

export interface DefinitionCandidate {
  file: string;
  line: number;
  recommended?: boolean;
  match?: "match" | "mismatch" | "unknown";
  reason?: string;
}

export interface TreeNode {
  /** 树内唯一键：例化路径 */
  key: string;
  /** 显示名：例化名（顶层为模块名） */
  label: string;
  moduleName: string;
  referenceLanguage?: HdlLang;
  kind: NodeKind;
  file?: string;
  line?: number;
  /** 例化点（父模块文件与该例化所在行），顶层节点无；用于「跳到父模块中的例化位置」 */
  instFile?: string;
  instLine?: number;
  recursive: boolean;
  problem?: string;
  definitionCandidates?: DefinitionCandidate[];
  /** 显式逻辑库绑定后，诊断范围只收录该库中的声明和实现。 */
  bindingFiles?: string[];
  children: TreeNode[];
}

export interface Hierarchy {
  tops: TreeNode[];
  /** 候选顶层模块名（未被任何模块例化） */
  topCandidates: string[];
  /** 自动识别的顶层；仿真候选解包出的 DUT 可能已被例化而不在 topCandidates 中 */
  autoTop?: string;
  /** 孤儿模块定义：无父（未被例化）且无子（不例化任何模块） */
  unused: { name: string; file: string; line: number }[];
}

/** 测试台命名（次优先信号）：tb_/tbs_/test_ 前缀或 _tb/_test 后缀。 */
const TB_NAME_RE = /^(?:tb|tbs|test)_|_(?:tb|test)$/i;
/** 验证环境目录（主优先信号）：定义文件位于 sim/tb/test 等目录段内的候选靠后。 */
const SIM_PATH_RE =
  /(^|[/\\])(sim|sim_\d+|tb|tbs|test|tests|testbench|verification|simulation|dv|uvm|bench)([/\\]|$)/i;

/**
 * 所有扫描文件的最长公共目录前缀（段级、大小写不敏感）。
 * SIM_PATH_RE 只对工程相对路径判定：工程根或夹具本身位于 tests/ 等目录段下时，
 * 用绝对路径会把所有模块误判为仿真候选。
 */
function commonDirPrefix(paths: string[]): string {
  if (paths.length === 0) return "";
  const dirs = paths.map((p) => p.replace(/\\/g, "/").split("/").slice(0, -1));
  let prefix = dirs[0];
  for (const d of dirs.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < d.length && d[i].toLowerCase() === prefix[i].toLowerCase()) i++;
    prefix = prefix.slice(0, i);
  }
  return prefix.length > 0 ? prefix.join("/") + "/" : "";
}

/**
 * 多候选顶层自动识别：测试台/仿真候选先向内「解包」出 DUT（可达子图最大的已定义子模块），
 * 再在所有候选的有效顶层中取可达子图最大者。仿真环境通常例化真实顶层，
 * 导致真实顶层不在候选中，直接过滤仿真候选会误选孤立小模块。
 */
function autoPickTop(
  candidates: string[],
  index: ModuleIndex,
  structByModule: Map<string, ModuleInfo>,
  childIdentity: (owner: ModuleInfo, instance: InstanceInfo) => string,
  rootPrefix = "",
): string | undefined {
  if (candidates.length === 0) return undefined;
  const sizeCache = new Map<string, number>();
  const childrenOf = (key: string): string[] => {
    const module = structByModule.get(key);
    return module?.instances.map(inst => childIdentity(module, inst)) ?? [];
  };
  const reachableSize = (root: string): number => {
    const cached = sizeCache.get(root);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    const stack = [root];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const child of childrenOf(cur)) stack.push(child);
    }
    sizeCache.set(root, seen.size);
    return seen.size;
  };
  const fileOf = (name: string) => {
    const file = (structByModule.get(name)?.file ?? "").replace(/\\/g, "/");
    return rootPrefix && file.toLowerCase().startsWith(rootPrefix.toLowerCase())
      ? file.slice(rootPrefix.length)
      : file;
  };
  const isTb = (name: string) =>
    TB_NAME_RE.test(structByModule.get(name)?.name ?? name) || SIM_PATH_RE.test(fileOf(name));
  const unwrap = (name: string): string => {
    let cur = name;
    const seen = new Set([cur]);
    while (isTb(cur)) {
      const children = childrenOf(cur).filter(m => structByModule.has(m) && !seen.has(m));
      if (children.length === 0) break;
      let bestChild = children[0];
      for (const c of children.slice(1)) {
        if (reachableSize(c) > reachableSize(bestChild)) bestChild = c;
      }
      cur = bestChild;
      seen.add(cur);
    }
    return cur;
  };
  let best: string | undefined;
  let bestSize = -1;
  for (const name of candidates) {
    const eff = unwrap(index.identity(name));
    const size = reachableSize(eff);
    if (size > bestSize || (size === bestSize && best !== undefined && isTb(best) && !isTb(eff))) {
      best = eff;
      bestSize = size;
    }
  }
  return best === undefined ? undefined : structByModule.get(best)?.name ?? candidates.find(name => index.identity(name) === best);
}

/**
 * 构建例化层级树。
 * @param index 模块索引
 * @param structures 文件路径 → 该文件的模块结构（含例化边）
 * @param topName 指定顶层；缺省自动识别（唯一候选直接采用，多候选时仿真/测试台候选先解包出 DUT，再取可达子图最大者）
 */
export function buildHierarchy(
  index: ModuleIndex,
  structures: Map<string, ModuleInfo[]>,
  topName?: string,
  libraries: ReadonlyMap<string, string> = new Map(),
): Hierarchy {
  const structByModule = new Map<string, ModuleInfo>();
  const partsByModule = new Map<string, ModuleInfo[]>();
  for (const modules of structures.values()) {
    for (const m of modules) {
      const key = moduleIdentity(m.name, !!m.vhdl);
      const parts = partsByModule.get(key) ?? [];
      parts.push(m); partsByModule.set(key, parts);
    }
  }
  for (const [key, parts] of partsByModule) {
    const { name, vhdl } = parts[0];
    const language = vhdl ? "vhdl" : "verilog";
    if (index.problem(name, language) || index.resolve(name, language)?.isIp) continue;
    const preferred = index.preferredFile(name, language);
    const { implementation } = bindModuleParts(selectModuleParts(parts, preferred));
    if (implementation) structByModule.set(key, implementation);
  }

  const fileLibraries = new Map([...libraries].map(([file, library]) => [filePathKey(file), library.toLowerCase()]));
  const hasUnisimLibrary = [...fileLibraries.values()].includes("unisim");
  const libraryOf = (file: string) => fileLibraries.get(filePathKey(file)) ?? "work";
  const bindLibrary = (name: string, library: string) => {
    const candidates = (partsByModule.get(moduleIdentity(name, true)) ?? []).filter(part => libraryOf(part.file) === library);
    return { ...bindModuleParts(selectModuleParts(candidates, index.preferredFile(name, "vhdl"))), candidates, library };
  };
  const bindings = new Map<string, ReturnType<typeof bindLibrary>>();
  function primitiveBinding(owner: ModuleInfo, instance: InstanceInfo) {
    if (!instance.library || (instance.library !== "unisim" && !isVendorPrimitive(instance.module, true))) return undefined;
    const library = instance.library === "work" ? libraryOf(owner.file) : instance.library;
    const key = `${library}.${instance.module.toLowerCase()}`;
    if (!bindings.has(key)) bindings.set(key, bindLibrary(instance.module, library));
    const binding = bindings.get(key)!;
    if (instance.library === "work" && !binding.candidates.length && index.resolve(instance.module, "vhdl")?.isIp) return undefined;
    return binding;
  }
  function childIdentity(owner: ModuleInfo, instance: InstanceInfo) {
    const binding = primitiveBinding(owner, instance);
    if (binding && !binding.candidates.length) return `${binding.library}.${instance.module.toLowerCase()}`;
    return index.identity(instance.module, owner.vhdl ? "vhdl" : "verilog");
  }

  const instantiated = new Set<string>();
  for (const m of structByModule.values()) {
    for (const inst of m.instances) {
      instantiated.add(childIdentity(m, inst));
    }
  }

  const topCandidates = index
    .allNames()
    .filter(name => !index.resolve(name)?.isIp && !instantiated.has(index.identity(name)));

  const autoTop = autoPickTop(topCandidates, index, structByModule, childIdentity, commonDirPrefix([...structures.keys()]));
  const chosenTop = topName ?? autoTop;

  const buildNode = (
    moduleName: string,
    label: string,
    key: string,
    ancestors: Set<string>,
    referenceLanguage?: HdlLang,
    binding?: ReturnType<typeof bindLibrary>,
    library?: string,
  ): TreeNode => {
    const def = binding ? binding.definition : index.resolve(moduleName, referenceLanguage);
    const isIp = def && "isIp" in def && def.isIp;
    const problem = binding ? binding.problem : index.problem(moduleName, referenceLanguage);
    const identity = binding ? `${binding.library}.${moduleName.toLowerCase()}` : index.identity(moduleName, referenceLanguage);
    const candidates = binding ? binding.candidates : index.candidates(moduleName, referenceLanguage);
    const allowPrimitive = binding?.library === "unisim" ? !hasUnisimLibrary : !library || library === "work";
    const primitive = !def && !problem && allowPrimitive && isVendorPrimitive(moduleName, referenceLanguage === "vhdl");
    const node: TreeNode = {
      key,
      label,
      moduleName,
      ...(referenceLanguage ? { referenceLanguage } : {}),
      kind: def ? (isIp ? "ip" : "module") : primitive ? "primitive" : "unresolved",
      ...(binding ? { bindingFiles: [...new Set((problem ? candidates : [def, binding.implementation]).flatMap(part => part ? [part.file] : []))] } : {}),
      file: def?.file,
      line: def?.line,
      recursive: ancestors.has(identity),
      children: [],
      ...(candidates.length > 1 ? { definitionCandidates: candidates.map(candidate => ({ file: candidate.file, line: candidate.line })) } : {}),
      ...(problem ? { problem } : {}),
    };
    if (node.recursive || problem || isIp) return node;
    const struct = binding ? binding.implementation : structByModule.get(identity);
    if (!struct || struct.instances.length === 0) return node;
    // children 懒构建：getter 首次访问时才物化直接子节点（子节点的 children 同样懒）。
    // 菱形复用高的工程例化路径数随深度指数增长，全量展开会组合爆炸；
    // UI 只渲染展开的行，懒构建让成本随实际访问的层级走。
    const nextAncestors = new Set(ancestors).add(identity);
    let built: TreeNode[] | undefined;
    Object.defineProperty(node, "children", {
      enumerable: true,
      get: () => {
        built ??= struct.instances.map((inst) => {
          const child = buildNode(inst.module, inst.inst, `${key}/${inst.inst}`, nextAncestors, struct.vhdl ? "vhdl" : "verilog", primitiveBinding(struct, inst), inst.library);
          child.instFile = struct.file;
          child.instLine = inst.line;
          return child;
        });
        return built;
      },
    });
    return node;
  };

  const tops: TreeNode[] = [];
  if (chosenTop) {
    tops.push(buildNode(chosenTop, chosenTop, chosenTop, new Set()));
  }

  // 未使用 = 无父（未被任何模块例化）且无子（自身不例化任何模块）的孤儿模块；
  // tb 等有子的顶层候选、被其他顶层收纳的模块都不算
  const unused = index
    .allDefs()
    .filter(
      (d) =>
        !d.isIp &&
        !instantiated.has(moduleIdentity(d.name, !!d.vhdl)) &&
        (structByModule.get(moduleIdentity(d.name, !!d.vhdl))?.instances.length ?? 0) === 0 &&
        (chosenTop === undefined || moduleIdentity(d.name, !!d.vhdl) !== index.identity(chosenTop)),
    )
    .map((d) => ({ name: d.name, file: d.file, line: d.line }));

  return { tops, topCandidates, autoTop, unused };
}
