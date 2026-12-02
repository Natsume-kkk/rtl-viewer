import type { IpInfo, ModuleInfo } from "../parser";
import { ModuleIndex, type DefinitionPreference } from "../model";
import { buildHierarchy, type TreeNode } from "../model/hierarchy";
import { filePathKey } from "../file-path";

/** 结构快照只用于本次分析，不覆盖磁盘索引或用户的定义选择。 */
export function syntaxScope(structures: Map<string, ModuleInfo[]>, ips: IpInfo[], preferences: ReadonlyMap<string, DefinitionPreference>, top?: string, libraries?: ReadonlyMap<string, string>) {
  const index = new ModuleIndex(libraries);
  for (const modules of structures.values()) index.addStructure(modules);
  for (const ip of ips) index.addIp(ip.name, ip.file);
  index.restorePreferences(preferences);
  const topology = buildHierarchy(index, structures, top, libraries).tops;
  return { index, topology, ...topologyScope(index, topology) };
}

export function topologyScope(index: ModuleIndex, topology: TreeNode[]) {
  const modules = new Set<string>();
  const variants = new Map<string, Set<string | undefined>>();
  const files = new Set<string>();
  const ipFiles = new Set<string>();
  const pending = [...topology];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.kind === "primitive") continue;
    const key = node.bindingKey ?? index.identity(node.moduleName, node.referenceLanguage);
    const identity = key + "|" + (node.explicitArchitecture ?? "");
    if (modules.has(identity)) continue;
    modules.add(identity);
    const requests = variants.get(key) ?? new Set();
    requests.add(node.explicitArchitecture);
    variants.set(key, requests);
    if (node.kind === "ip" && node.file) ipFiles.add(filePathKey(node.file));
    const boundFiles = node.bindingFiles ?? index.bindingFiles(node.moduleName, node.referenceLanguage).map(definition => definition.file);
    for (const file of boundFiles) files.add(filePathKey(file));
    pending.push(...node.children);
  }
  return { files, ipFiles, variants };
}
