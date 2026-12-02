import type { HdlLang, InstanceInfo, ModuleInfo } from "../parser";
import { isVendorPrimitive } from "./vendor-primitives";
import { ModuleIndex, boundInstances, type DefinitionChoice } from "./index";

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

export interface DefinitionCandidate extends DefinitionChoice {
  selected?: boolean;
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
  bindingKey?: string;
  explicitArchitecture?: string;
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
  rootPrefix = "",
): string | undefined {
  if (candidates.length === 0) return undefined;
  const sizeCache = new Map<string, number>();
  const childrenOf = (key: string): string[] => {
    const module = structByModule.get(key);
    if (!module) return [];
    return module.instances.flatMap(inst => {
      const child = index.instanceKey(module.file, inst);
      // 自动将测试台解包为 DUT 时，新的独立顶层必须仍能选中同一实现。
      return !inst.architecture || index.binding(child).selected?.architecture?.toLowerCase() === inst.architecture ? [child] : [];
    });
  };
  const reachableSize = (root: string): number => {
    const cached = sizeCache.get(root);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    const stack: { key: string; architecture?: string }[] = [{key: root}];
    while (stack.length > 0) {
      const {key, architecture} = stack.pop()!;
      const choice = index.binding(key, architecture).selected;
      const variant = key + "|" + (choice?.architecture?.toLowerCase() ?? architecture ?? "");
      if (seen.has(variant)) continue;
      seen.add(variant);
      if (choice) for (const inst of boundInstances(choice)) {
        stack.push({key: index.instanceKey(choice.file, inst), architecture: inst.architecture});
      }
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
  return best === undefined ? undefined : index.topLabel(best);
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
  libraries?: ReadonlyMap<string, string>,
): Hierarchy {
  if (libraries) index.configureLibraries(libraries);
  const structByModule = new Map<string, ModuleInfo>();
  const instantiated = new Set<string>();
  const seen = new Set<string>();
  const edges = (key: string, architecture?: string) => {
    const id = architecture ? key + "(" + architecture + ")" : key;
    if (seen.has(id)) return;
    seen.add(id);
    const choice = index.binding(key, architecture).selected;
    const structure = choice?.implementation.structure;
    if (!structure) return;
    const instances = boundInstances(choice);
    if (!architecture) structByModule.set(key, { ...structure, instances });
    for (const instance of instances) {
      const child = index.instanceKey(structure.file, instance);
      instantiated.add(child);
      if (instance.architecture) edges(child, instance.architecture);
    }
  };
  for (const key of index.keys()) edges(key);
  const topCandidates = [...index.keys()].filter(key => !index.binding(key).definition?.isIp && !instantiated.has(key)).map(key => index.topLabel(key));
  const autoTop = autoPickTop(topCandidates, index, structByModule, commonDirPrefix([...structures.keys()]));
  const chosenTop = topName ?? autoTop;
  const mappedUnisim = libraries && [...libraries.values()].some(lib => lib.toLowerCase() === "unisim");

  function buildNode(identity: string, moduleName: string, label: string, key: string, ancestors: Set<string>, language?: HdlLang, instance?: InstanceInfo): TreeNode {
    const binding = index.binding(identity, instance?.architecture);
    const { definition, selected, problem } = binding;
    const implementation = selected?.implementation;
    const variant = selected?.architecture ? identity + "(" + selected.architecture + ")" : identity;
    const allowPrimitive = instance?.library === "unisim" ? !mappedUnisim : !instance?.library || instance.library === "work";
    const primitive = !problem && allowPrimitive && isVendorPrimitive(moduleName, language === "vhdl");
    const node: TreeNode = {
      key, label, moduleName, bindingKey: identity, explicitArchitecture: instance?.architecture, referenceLanguage: language,
      kind: definition ? definition.isIp ? "ip" : "module" : primitive ? "primitive" : "unresolved",
      file: definition?.file, line: definition?.line, recursive: ancestors.has(variant), children: [],
      bindingFiles: [...new Set((selected ? [selected.definition, selected.implementation] : binding.parts).filter(part => !part.isIp).map(part => part.file))],
      ...(problem && { problem }),
      ...(binding.options.length > 1 && { definitionCandidates: binding.options.map(option => ({
        file: option.file, line: option.line, architecture: option.architecture, entityFile: option.entityFile, selected: option === selected,
      })) }),
    };
    const instances = boundInstances(selected);
    if (!implementation || !instances.length || node.recursive) return node;
    const next = new Set(ancestors).add(variant);
    let children: TreeNode[] | undefined;
    Object.defineProperty(node, "children", { enumerable: true, get: () => children ??= instances.map(inst => {
      const child = buildNode(index.instanceKey(implementation.file, inst), inst.module, inst.inst, key + "/" + inst.inst, next, implementation.vhdl ? "vhdl" : "verilog", inst);
      child.instFile = implementation.file;
      child.instLine = inst.line;
      return child;
    }) });
    return node;
  }

  const root = chosenTop && index.identity(chosenTop);
  const tops = root && chosenTop ? [buildNode(root, chosenTop, chosenTop, chosenTop, new Set())] : [];
  const unused = index.allDefs().filter(def => {
    const key = index.keyOf(def);
    return !def.isIp && !instantiated.has(key) && !structByModule.get(key)?.instances.length && key !== root;
  }).map(({name, file, line}) => ({name, file, line}));
  return { tops, topCandidates, autoTop, unused };
}
