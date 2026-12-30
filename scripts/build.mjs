#!/usr/bin/env node
/** 装配 Release 产物：一个 `tar.gz` + 它的 `sha256`。
 *
 *  ⚠️ **产物是平台无关的**（纯 JS + 一份 wasm），由调用方自己的 node 跑。
 *  名字里**故意不写 `macos-arm64`** —— 它跑在哪都一样，而
 *  **只在 macOS arm64 上实测过**。把「只测过这一个平台」写成「只能用在这一个平台」
 *  是另一种假话，而且是会被人当成读数的那一种。实测范围写在 README。
 *
 *  ⚠️ 产物里**不许有任何图纸**。最后一步逐条扫，发现 `.dwg` / `.dxf` 直接失败 ——
 *  「别忘了删掉测试用的图」是一件需要人记得的事，而需要人记得的事会被忘掉。
 */
import { execFileSync } from "node:child_process";
import { releaseTarArgs } from "./archive-tar.mjs";
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync, utimesSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const LW = join(ROOT, "node_modules", "@mlightcad", "libredwg-web");
if (!existsSync(LW)) { console.error("✗ 先 npm ci —— node_modules/@mlightcad/libredwg-web 不在"); process.exit(1); }

const STAGE = join(ROOT, "dist", "stage");
const PKG = join(STAGE, "dwg2json");          // tar 里的顶层目录名，解包时 --strip-components=1
rmSync(join(ROOT, "dist"), { recursive: true, force: true });
mkdirSync(join(PKG, "vendor", "libredwg-web"), { recursive: true });

/* ① 转换器本体。**唯一一处改写**：把 npm 包名换成 vendor 的相对路径 ——
      产物里没有 node_modules，而相对 import 不依赖任何解析规则。 */
const src = readFileSync(join(ROOT, "src", "dwg2json.mjs"), "utf8");
const patched = src.replace('from "@mlightcad/libredwg-web"', 'from "./vendor/libredwg-web/lib/index.js"');
if (patched === src) { console.error("✗ 没找到要改写的 import —— 源码动过了，build 要跟着改"); process.exit(1); }
writeFileSync(join(PKG, "dwg2json.mjs"), patched, { mode: 0o755 });
/* ⚠️⚠️ **`ent.mjs` 要跟着进产物**（0.1.1 起）：它是 `dwg2json.mjs` 的相对 import。
   漏了的话**开发模式一切正常**（src/ 下两个文件挨着），而产物里是
   `Cannot find module './ent.mjs'` —— 一个只在用户那台机器上出现的失败。
   > 这正是 Studio 那边 `shared/` 漏进 `extraResources` 那一族（`00` §63.1）。
   下面那条「源码里 import 的每个相对文件都在产物里」把它钉住，而不是靠这一行被记得。 */
for (const rel of [...patched.matchAll(/from "\.\/([A-Za-z0-9_.-]+\.mjs)"/g)].map((m) => m[1])) {
  if (!existsSync(join(ROOT, "src", rel))) { console.error(`✗ 源码 import 了 ./${rel}，而 src/ 下没有它`); process.exit(1); }
  cpSync(join(ROOT, "src", rel), join(PKG, rel));
}

/* ② vendor：只拷运行时真要的。
      ⚠️ `lib/libredwg.js` 用 `import '../wasm/libredwg-web.js'`，而那个 loader
      再按 `import.meta.url` 找 `.wasm` —— 所以这两层的**相对位置不能变**。 */
for (const rel of ["lib", "wasm", "package.json", "README.md"]) {
  cpSync(join(LW, rel), join(PKG, "vendor", "libredwg-web", rel), { recursive: true });
}
// .map / .d.ts 是开发用的，产物里 11 MB 已经够大了
const sweep = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
  const p = join(d, e.name);
  if (e.isDirectory()) sweep(p);
  else if (/\.(map|d\.ts)$/.test(e.name)) rmSync(p);
} };
sweep(join(PKG, "vendor", "libredwg-web"));

/* ③ 许可必须随产物走 —— GPL 要求分发时带上许可与来源。 */
cpSync(join(ROOT, "LICENSE"), join(PKG, "LICENSE"));
cpSync(join(ROOT, "NOTICE.md"), join(PKG, "NOTICE.md"));
writeFileSync(join(PKG, "VERSION"), `quetail-cad-converter ${version}\n`);

/* ④ 扫一遍：不许有图纸，不许带这台机器的绝对路径。 */
const all = [];
(function rec(d) { for (const e of readdirSync(d, { withFileTypes: true })) {
  const p = join(d, e.name); if (e.isDirectory()) rec(p); else all.push(p);
} })(PKG);
const drawings = all.filter((p) => /\.(dwg|dxf|rvt|skp)$/i.test(p));
if (drawings.length) { console.error("✗ 产物里有图纸：" + drawings.join(" ")); process.exit(1); }
/* quetail-cad-converter#15：`??` 只挡 undefined —— `HOME=""`（CI 里真实存在）时
   `includes("")` 对一切文本恒真，构建必败。空串同样要回退。 */
const home = process.env.HOME || "/Users";
/* quetail-cad-converter#15：无后缀的产物文件（VERSION / LICENSE）原来漏扫 —— 它们一样是文本，
   一样可能带本机路径。反过来二进制（wasm）不能按 utf8 读，按后缀白名单扫会漏、按全部扫会误伤，
   就按「黑名单已知的二进制后缀除外」扫。 */
const leaks = all.filter((p) => !/\.(wasm|gz|tar|png|ico)$/i.test(p) && readFileSync(p, "utf8").includes(home));
if (leaks.length) { console.error("✗ 产物里带了本机绝对路径：" + leaks.map((p) => relative(PKG, p)).join(" ")); process.exit(1); }

/* ⑤ 打包。⚠️ 尽量可复现：排序 + 固定 uid/gid/mtime + gzip 不写时间戳。
      **可复现不是整洁** —— Studio 把 sha256 写死在代码里，
      而「同一份源码构建两次得到两个哈希」会让「改没改过」永远说不清。
   ⚠️ **时间戳用 `utimesSync` 定，不用 `tar --mtime`** —— macOS 自带的是 bsdtar 3.5，
      它**没有** `--mtime`（实测「Option --mtime is not supported」）。
      uid/gid 的选项也不是两边通用的：GNU tar 不认 `--uid` / `--no-mac-metadata`。
      参数在 `archive-tar.mjs`，macOS 那一组原样留着。 */
const tarName = `dwg2json-${version}.tar.gz`;
const tarPath = join(ROOT, "dist", tarName);
const files = all.map((p) => relative(STAGE, p)).sort();
const filelist = join(ROOT, "dist", "filelist.txt");
const pkgTar = join(ROOT, "dist", "pkg.tar");
writeFileSync(filelist, files.join("\n") + "\n");
const FIXED = new Date("2026-01-01T00:00:00Z");
const touchAll = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
  const q = join(d, e.name); if (e.isDirectory()) touchAll(q); utimesSync(q, FIXED, FIXED);
} };
touchAll(STAGE); utimesSync(STAGE, FIXED, FIXED);
execFileSync("tar", releaseTarArgs({ stage: STAGE, archive: pkgTar, filelist }), {
  stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" },
});
// gzip -n：不把文件名和时间戳写进 gz 头。输出重定向直接交给 fd，不能再过 `sh -c`：
// 检出路径或版本号里的 `$()` / 反引号会被 shell 当成命令执行，构建机即被注入。
try {
  const fd = openSync(tarPath, "w");
  try {
    execFileSync("gzip", ["-9", "-n", "-c", pkgTar], { stdio: ["ignore", fd, "inherit"] });
  } finally {
    closeSync(fd);
  }
} catch (e) {
  // gzip 失败时删掉残缺包，避免后面的 sha256 把半截产物算成“成功结果”。
  rmSync(tarPath, { force: true });
  throw e;
}
rmSync(pkgTar);
rmSync(filelist);
rmSync(STAGE, { recursive: true, force: true });

const sha = createHash("sha256").update(readFileSync(tarPath)).digest("hex");
writeFileSync(`${tarPath}.sha256`, `${sha}  ${tarName}\n`);
console.log(`✓ dist/${tarName}  ${statSync(tarPath).size} 字节`);
console.log(`  sha256  ${sha}`);
console.log(`\n本地装配完成。发布前须确认 v${version} 为新版本，禁止覆盖已发布的同版文件。授权后按 README 逐项核对归档、对应源码和工坊固定校验值。`);
