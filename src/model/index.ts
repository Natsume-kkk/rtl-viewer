import { detectLang, type HdlLang, type InstanceInfo, type ModuleInfo, type SourceUnit } from "../parser";
import { filePathKey } from "../file-path";

export interface ModuleDef {
  name: string;
  file: string;
  line: number;
  isIp: boolean;
  structure?: ModuleInfo;
  vhdl?: ModuleInfo["vhdl"];
}

export function moduleIdentity(name: string, vhdl: boolean): string {
  return vhdl ? `vhdl:${name.toLowerCase()}` : name;
}

/** 结构与详细解析共享绑定规则；只有 VHDL 声明及唯一实现允许跨文件组合。 */
export function bindModuleParts<T extends { vhdl?: ModuleInfo["vhdl"] }>(parts: readonly T[]): {
  definition?: T; implementation?: T; problem?: string;
} {
  if (!parts.length) return {};
  if (!parts.every(part => part.vhdl)) {
    return parts.length === 1 ? { definition: parts[0], implementation: parts[0] }
      : { problem: "存在多个同名 module／定义，尚未确定绑定" };
  }
  const entities = parts.filter(part => part.vhdl!.entity);
  if (entities.length > 1) return { problem: "存在多个同名 entity，尚未确定绑定" };
  const definition = entities[0] ?? parts[0];
  const architectures = parts.reduce((count, part) => count + part.vhdl!.architectures.length, 0);
  if (architectures > 1) return { definition, problem: "存在多个 architecture，尚未确定绑定" };
  return { definition, implementation: parts.find(part => part.vhdl!.architectures.length) ?? definition };
}

export function selectModuleParts<T extends { file: string; vhdl?: ModuleInfo["vhdl"] }>(parts: readonly T[], preferredFile?: string): readonly T[] {
  if (!preferredFile) return parts;
  const preferred = parts.find(part => filePathKey(part.file) === filePathKey(preferredFile));
  if (!preferred) return parts;
  if (preferred.vhdl && !preferred.vhdl.entity) return [...parts.filter(part => part.vhdl?.entity), preferred];
  return [preferred];
}

export interface DefinitionChoice {
  file: string;
  architecture?: string;
  entityFile?: string;
}

export type DefinitionPreference = string | DefinitionChoice;

export interface BindingSettings {
  libraries: [string, string][];
  preferences: [string, DefinitionChoice][];
  ips: { name: string; file: string }[];
}

export interface BindingOption extends DefinitionChoice {
  line: number;
  definition: ModuleDef;
  implementation: ModuleDef;
  unit?: SourceUnit;
}

export interface ModuleBinding {
  key: string;
  parts: ModuleDef[];
  options: BindingOption[];
  selected?: BindingOption;
  definition?: ModuleDef;
  problem?: string;
}

export function boundInstances(choice?: BindingOption): InstanceInfo[] {
  const instances = choice?.implementation.structure?.instances ?? [];
  const unit = choice?.unit;
  return unit?.instanceStart === undefined ? instances : instances.slice(unit.instanceStart, unit.instanceStart + (unit.instanceCount ?? 0));
}

function choicesFor(parts: ModuleDef[]): BindingOption[] {
  const option = (definition: ModuleDef, implementation = definition, architecture?: string): BindingOption => {
    const unit = implementation.structure?.units?.find(item => item.architecture?.toLowerCase() === architecture?.toLowerCase());
    return { definition, implementation, file: implementation.file, line: unit?.line ?? implementation.line, unit,
      ...(architecture && { architecture, entityFile: definition.file }) };
  };
  if (!parts.length || !parts[0].vhdl) return parts.map(part => option(part));
  const entities = parts.filter(part => part.vhdl?.entity);
  const options: BindingOption[] = [];
  for (const implementation of parts) {
    for (const architecture of implementation.vhdl!.architectures) {
      const declarations = implementation.vhdl!.entity || !entities.length ? [implementation] : entities;
      for (const definition of declarations) options.push(option(definition, implementation, architecture));
    }
  }
  for (const entity of entities) if (!options.some(choice => choice.definition === entity)) options.push(option(entity));
  return options;
}

function matchesChoice(option: BindingOption, preference: DefinitionPreference): boolean {
  const target = typeof preference === "string" ? { file: preference } : preference;
  return filePathKey(option.file) === filePathKey(target.file)
    && (!target.entityFile || filePathKey(option.definition.file) === filePathKey(target.entityFile))
    && (!target.architecture || option.architecture?.toLowerCase() === target.architecture.toLowerCase());
}

/** 模块、库和 architecture 共用的工程绑定。选中项保留原始文件及定位，键仅用于比较。 */
export class ModuleIndex {
  private groups = new Map<string, ModuleDef[]>();
  private vhdlKeys = new Map<string, Set<string>>();
  private ipNames = new Map<string, Set<string>>();
  private preferences = new Map<string, DefinitionChoice>();
  private bindings = new Map<string, ModuleBinding>();
  private libraries = new Map<string, string>();

  constructor(libraries?: ReadonlyMap<string, string>) {
    if (libraries) this.configureLibraries(libraries);
  }

  configureLibraries(libraries: ReadonlyMap<string, string>): void {
    const normalized = new Map([...libraries].map(([file, library]) => [filePathKey(file), library.toLowerCase()]));
    if (this.libraries.size === normalized.size && [...normalized].every(([file, lib]) => this.libraries.get(file) === lib)) return;
    const parts = [...this.groups.values()].flat();
    this.libraries = normalized;
    this.groups.clear(); this.vhdlKeys.clear(); this.ipNames.clear(); this.bindings.clear();
    for (const part of parts) this.addModule(part);
  }

  libraryOf(file: string): string { return this.libraries.get(filePathKey(file)) ?? "work"; }

  keyOf(def: { name: string; file: string; vhdl?: ModuleInfo["vhdl"] }): string {
    return def.vhdl ? this.vhdlKey(def.name, this.libraryOf(def.file)) : def.name;
  }

  private vhdlKey(name: string, library: string): string { return `vhdl:${library.toLowerCase()}.${name.toLowerCase()}`; }

  addModule(def: ModuleDef): void {
    const key = this.keyOf(def);
    const list = this.groups.get(key) ?? [];
    list.push(def);
    this.groups.set(key, list);
    this.bindings.clear();
    const names = def.vhdl ? this.vhdlKeys : def.isIp ? this.ipNames : undefined;
    if (names) {
      const lower = def.name.toLowerCase();
      const keys = names.get(lower) ?? new Set();
      keys.add(key); names.set(lower, keys);
    }
  }

  addStructure(modules: ModuleInfo[]): void {
    for (const m of modules) this.addModule({ name: m.name, file: m.file, line: m.line, isIp: false, vhdl: m.vhdl, structure: m });
  }

  addIp(name: string, file: string): void { this.addModule({ name, file, line: 1, isIp: true }); }

  identity(name: string, language?: HdlLang): string {
    if (name.startsWith("vhdl:") || this.groups.has(name) && language !== "vhdl") return name;
    if (name.includes(".")) return `vhdl:${name.toLowerCase()}`;
    const keys = this.vhdlKeys.get(name.toLowerCase());
    const work = this.vhdlKey(name, "work");
    const vhdl = keys?.has(work) ? work : keys?.size === 1 ? [...keys][0] : undefined;
    if (language === "vhdl" && vhdl) return vhdl;
    if (this.groups.has(name)) return name;
    const ips = this.ipNames.get(name.toLowerCase());
    if (language === "vhdl" && ips?.size === 1) return [...ips][0];
    return vhdl ?? (language === "vhdl" ? work : name);
  }

  instanceKey(ownerFile: string, instance: Pick<InstanceInfo, "module" | "library">): string {
    if (detectLang(ownerFile) !== "vhdl") return this.identity(instance.module, "verilog");
    const library = !instance.library || instance.library === "work" ? this.libraryOf(ownerFile) : instance.library;
    const key = this.vhdlKey(instance.module, library);
    if (this.groups.has(key) || instance.library && instance.library !== "work" || this.vhdlKeys.has(instance.module.toLowerCase())) return key;
    return this.identity(instance.module, "vhdl");
  }

  binding(key: string, architecture?: string): ModuleBinding {
    const cacheKey = architecture ? key + "(" + architecture.toLowerCase() + ")" : key;
    const cached = this.bindings.get(cacheKey);
    if (cached) return cached;
    const parts = this.groups.get(key) ?? [];
    let options = choicesFor(parts);
    if (architecture) options = options.filter(option => option.architecture?.toLowerCase() === architecture.toLowerCase());
    const preference = this.preferences.get(key);
    const matching = preference && options.filter(option => matchesChoice(option, preference));
    const selected = matching?.length === 1 ? matching[0] : options.length === 1 ? options[0] : undefined;
    const entities = parts.filter(part => part.vhdl?.entity);
    const definition = selected?.definition ?? (entities.length === 1 ? entities[0] : undefined);
    let problem: string | undefined;
    if (!selected && parts.length) {
      problem = architecture && !options.length ? `未找到指定的 architecture ${architecture}`
        : bindModuleParts(parts).problem ?? "定义或实现尚未确定绑定";
      problem += "\n" + parts.map(part => `${part.file}:${part.line}`).join("\n");
    }
    const binding = { key, parts, options, selected, definition, problem };
    this.bindings.set(cacheKey, binding);
    return binding;
  }

  keys(): IterableIterator<string> { return this.groups.keys(); }

  resolve(name: string, language?: HdlLang): ModuleDef | undefined { return this.binding(this.identity(name, language)).definition; }

  bindingFiles(name: string, language?: HdlLang): ModuleDef[] {
    const b = this.binding(this.identity(name, language));
    if (!b.selected) return [...b.parts];
    return [...new Set([b.selected.definition, b.selected.implementation])].filter(part => !part.isIp);
  }

  private locatePreference(name: string, preference: DefinitionPreference, migrate = false): { key: string; option: BindingOption } | undefined {
    const lookup = (key: string) => {
      const options = this.binding(key).options;
      let matches = options.filter(option => matchesChoice(option, preference));
      if (!matches.length && typeof preference === "string") matches = options.filter(option => filePathKey(option.definition.file) === filePathKey(preference));
      return matches.length === 1 ? { key, option: matches[0] } : undefined;
    };
    const exact = lookup(this.identity(name));
    if (exact || !migrate) return exact;
    // 旧记录只含模块名及文件路径。路径必须唯一识别库、声明和实现。
    const matches = [...this.groups].filter(([, parts]) => parts[0].name.toLowerCase() === name.toLowerCase())
      .flatMap(([key]) => lookup(key) ?? []);
    return matches.length === 1 ? matches[0] : undefined;
  }

  setPreferred(name: string, file: string, architecture?: string, entityFile?: string): boolean {
    const match = this.locatePreference(name, { file, architecture, entityFile }, !this.groups.has(name));
    if (!match) return false;
    const option = match.option;
    this.preferences.set(match.key, { file: option.file, architecture: option.architecture, entityFile: option.entityFile });
    this.bindings.clear();
    return true;
  }

  restorePreferences(saved: ReadonlyMap<string, DefinitionPreference>): void {
    const restored = new Map<string, BindingOption | null>();
    for (const [name, preference] of saved) {
      const match = this.locatePreference(name, preference, typeof preference === "string");
      if (!match) continue;
      const previous = restored.get(match.key);
      restored.set(match.key, previous === undefined || previous === match.option ? match.option : null);
    }
    this.preferences.clear();
    for (const [key, option] of restored) if (option) {
      this.preferences.set(key, { file: option.file, architecture: option.architecture, entityFile: option.entityFile });
    }
    this.bindings.clear();
  }

  savedPreferences(): Map<string, DefinitionChoice> { return new Map(this.preferences); }
  settings(): BindingSettings {
    const ips = [...this.groups.values()].flatMap(parts => parts.filter(part => part.isIp).map(({name, file}) => ({name, file})));
    return { libraries: [...this.libraries], preferences: [...this.preferences], ips };
  }
  preferredFile(name: string, language?: HdlLang): string | undefined {
    const file = this.preferences.get(this.identity(name, language))?.file;
    return file && filePathKey(file);
  }
  candidates(name: string, language?: HdlLang): ModuleDef[] { return [...this.binding(this.identity(name, language)).parts]; }
  allDefs(): ModuleDef[] { return [...this.keys()].flatMap(key => this.binding(key).definition ?? []); }
  topLabel(key: string): string {
    const name = this.groups.get(key)?.[0].name ?? key;
    return this.identity(name) === key ? name : key.replace(/^vhdl:/, "");
  }
  allNames(): string[] { return [...this.keys()].map(key => this.topLabel(key)); }
  problem(name: string, language?: HdlLang): string | undefined { return this.binding(this.identity(name, language)).problem; }
}
