import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { collect, main, parseArgs, syntaxOptions } from "../scripts/rtl-lint";
import { decodeNodeSource } from "../src/app/node-source";

const roots: string[] = [];
afterEach(() => vi.restoreAllMocks());
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

it("CLI 与桌面扫描规则一致排除 EDA 生成目录", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-cli-scan-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, "good.v"), "module good; endmodule\n");
  for (const directory of ["build.cache", "build.hw", "build.runs", "build.sim", "build.gen", "build.ip_user_files"]) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
    fs.writeFileSync(path.join(root, directory, "generated.v"), "module generated; endmodule\n");
  }
  expect(collect(root)).toEqual([path.join(root, "good.v")]);
});

it("Node 磁盘读取使用严格 UTF-8 和 GBK 兜底", () => {
  expect(decodeNodeSource(Buffer.from([0x6d, 0x6f, 0x64, 0x75, 0x6c, 0x65, 0x20, 0x2f, 0x2f, 0x20, 0xd6, 0xd0]))).toBe("module // 中");
  expect(() => decodeNodeSource(Buffer.from([0x81, 0x30]))).toThrow();
});

it("CLI 未显式传入路径时扫描 root 而不是当前目录", () => {
  expect(parseArgs(["--root", "D:/project", "--no-external"]).paths).toEqual(["D:/project"]);
  expect(parseArgs(["--root", "D:/project", "src/top.v"]).paths).toEqual(["src/top.v"]);
});

it("CLI 隔离文件读取失败，显式路径去重，按文件头排除网表后仍导出报告", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rtl-cli-partial-"));
  roots.push(root);
  const good = path.join(root, "good.v"), bad = path.join(root, "bad.v"), netlist = path.join(root, "custom.v");
  fs.writeFileSync(good, "module good; initial x=1; endmodule\n");
  fs.writeFileSync(bad, Buffer.from([0xff, 0xfe, 0, 0]));
  fs.writeFileSync(netlist, "// Command : write_verilog\nmodule generated; endmodule\n");
  const csv = path.join(root, "report.csv");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(["--root", root, "--csv", csv, "--no-external", ...Array<string>(65).fill(good), bad, netlist])).toBe(2);
  const report = fs.readFileSync(csv, "utf8");
  expect(report).toContain("VLG-SY-003");
  expect(report).toContain("UTF-32");
  expect(report).toContain('"命令行范围","2","2","1"');
  expect(report).not.toContain(netlist);
});

it("CLI 相对 include 和 library 按 root 解析", () => {
  const options = syntaxOptions(parseArgs(["--root", "D:/project", "--include", "inc", "--include", "D:/shared", "--library", "vendor=lib/types.vhd"]));
  expect(options.includeDirs).toEqual([path.resolve("D:/project", "inc"), path.resolve("D:/shared")]);
  expect(options.vhdlLibraries).toEqual([{ library: "vendor", file: path.resolve("D:/project", "lib/types.vhd") }]);
});
