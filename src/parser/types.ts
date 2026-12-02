import type { ConstantValues } from "./static-generate";

export interface PortInfo {
  name: string;
  direction?: string;
  width?: string;
  /** 声明可确定为单比特，未指定位宽的自定义类型保持未知。 */
  scalar?: true;
  hasDefault?: boolean;
  typeDeclaration?: string;
  line?: number;
}

export interface ParameterInfo { name: string; defaultValue?: string; typeDeclaration?:string; line?: number }

export interface PortConnection {
  /** 命名连接的端口名；位置连接无此字段 */
  port?: string;
  /** 连接的表达式原文（去首尾空白），空连接为空串 */
  expr: string;
  line: number;
}

export interface InstanceInfo {
  module: string;
  inst: string;
  line: number;
  /** VHDL 直接实体例化的逻辑库，省略库名前缀时为 work。 */
  library?: string;
  architecture?: string;
  /** 端口连接表，仅 parseFileDetail（信号链分析）填充 */
  connections?: PortConnection[];
  /** 例化语句收尾所在行，仅 parseFileDetail 填充 */
  endLine?: number;
  /** 参数／generic 原文；仅按需详细解析填充。 */
  parameterOverrides?: { name?: string; expression: string }[];
  /** 例化类型在原文件中的偏移，用于 generate 区域归属。 */
  start?: number;
  /** 所属 generate 词法常量环境，只在按需分析视图填充。 */
  parameterEnvironment?: ConstantValues;
}

export interface DesignUnitRange {
  name: string;
  architecture?: string;
  start: number;
  bodyStart: number;
  end: number;
  incomplete?: boolean;
}

/** 结构扫描记录的原始半开区间，包含单元结束标记。 */
export interface SourceUnit {
  start: number;
  end: number;
  line: number;
  architecture?: string;
  incomplete?: boolean;
  instanceStart?: number;
  instanceCount?: number;
}

export interface ModuleInfo {
  units?: SourceUnit[];
  name: string;
  file: string;
  line: number;
  ports: PortInfo[];
  parameters?: ParameterInfo[];
  instances: InstanceInfo[];
  /** VHDL 声明与实现来源；结构扫描也保留，不能用端口或例化是否为空推断。 */
  vhdl?: { entity: boolean; architectures: string[] };
}

export interface IpInfo {
  name: string;
  file: string;
  vlnv?: string;
}
