#!/usr/bin/env node
/** dwg → `raw.ts` 契约的 JSON。**独立程序** —— 这是 GPL 边界（`doc/27` §2.1）。
 *
 *  ⚠️⚠️ 它链 `@mlightcad/libredwg-web`，而 libredwg 是 **GPL-3.0**。
 *  所以它既不 import Studio 的任何东西，Studio 也不 import 它 ——
 *  两边只经**命令行 + 一个 JSON 文件**说话。这个进程边界是整件事的前提。
 *
 *  契约（`server/src/cad/raw.ts`）：
 *    `--version`                        → 打一行版本，退出码 0
 *    `--in <abs.dwg> --out <abs.json>`  → 写 JSON，退出码 0；读不了就非 0 + stderr
 */
import { LibreDwg, Dwg_Error } from "@mlightcad/libredwg-web";
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
/* ⚠️ 实体映射搬进 `ent.mjs` 了（0.1.1）：那一段是这个转换器里**唯一有分支的地方**，
   而它的毛病只在真图上露脸（`POLYLINE2D`、`ATTRIB` 的嵌套 text、整个缺掉的 `ELLIPSE`）。
   搬出去之后契约自测能用**自拟数据**喂它，一份 dwg 都不用。
   ⚠️ 这一行是相对 import，`build.mjs` 把两个文件拷到同一层，所以产物里不用改写它。 */
import { ent, num, xy } from "./ent.mjs";

const a = process.argv.slice(2);
/* ⚠️ 版本不要写死。0.1.2 的 package.json 已经是 0.1.2，这里曾经印着 0.1.1，
   而自测只要求「有一行、里面有 GPL」，分叉了也全绿。
   开发时读上一级 package.json（名字对得上才算这份仓库）；
   装配产物旁边没有那份 package.json，就读 build 用同一个 version 写下的 VERSION。
   括号里的许可字样保持 `GPL-3.0`，不在这里改口径。 */
if (a.includes("--version")) {
  console.log(`quetail-dwg2json ${converterVersion()} (libredwg-web 0.8.3, GPL-3.0)`);
  process.exit(0);
}

function converterVersion() {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgPath = join(here, "..", "package.json");
  if (existsSync(pkgPath)) {
    /* quetail-cad-converter#15：解包运行环境里产物目录的**上一级**可能恰好躺着一份损坏的 package.json
       （跟转换器毫无关系的一份）—— JSON.parse 抛出去就是未捕获崩溃，而旁边明明有可靠的 VERSION。 */
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (pkg?.name === "quetail-cad-converter" && typeof pkg.version === "string" && pkg.version !== "") {
        return pkg.version;
      }
    } catch { /* 损坏的 package.json 当它没有，落到 VERSION */ }
  }
  const versionFile = join(here, "VERSION");
  if (existsSync(versionFile)) {
    const match = /^quetail-cad-converter\s+(\S+)\s*$/.exec(readFileSync(versionFile, "utf8").trim());
    if (match) return match[1];
  }
  console.error("找不到转换器版本");
  process.exit(1);
}
const inAt = a.indexOf("--in"), outAt = a.indexOf("--out");
if (inAt < 0 || outAt < 0) { console.error("用法：--in <x.dwg> --out <y.json>"); process.exit(2); }

const warnings = [];

/* ── 读文件时的错误码：**自己读，自己分档** ──
   ⚠️⚠️ **这里原来有两段注释，写着「这件事在这个进程里做不到」，而那是错的。**
   原文说：libredwg 把「Open dwg file with error code: N」**直接写 fd 1**，
   劫持 `console.log` 和 `process.stdout.write` 都拦不住，所以只能由调用方去捞 stdout。
   **三条实测把它全推翻了**：
   ① 那一行是 npm 封装层 `lib/libredwg.js` 里一句 `console.warn` 打的，不是 WASM 写的；
   ② 所以它在 **stderr** 上，不在 stdout 上 —— 调用方捞 stdout **一个字都捞不到**；
   ③ 封装层的 `dwg_read_data()` 把 `result.error` **吞掉**只打一行警告，
      而 WASM 的 `dwg_read_file()` 本来就返回 `{ data, error }` —— 绕过封装就拿得到。
   > **「这件事做不到」是整段推理里最该去验的一句，而它当时一次都没被验过。**
   > 一句写进注释的「做不到」，会让下一个人把补救做在错的那一侧。

   分档按 libredwg 自己的分界线（`Dwg_Error`，`< 128` 是可恢复的）：
   · `0`                → 干净读完；
   · `1..127`（CRC 坏、不支持的类、句柄非法…）→ **它恢复过这份文件**：图能看，
     但可能有实体丢了或位置不对 → 进 `stats.warnings`，退出码仍是 0；
   · `>= 128`（找不到段 / 内部错 / INVALIDDWG / IO / 内存）→ **这不是一份读得出来的图**
     → 非 0 退出 + stderr 说为什么。
   ⚠️ 第三档原来是**退出码 0 加一份空 JSON**（实测：喂一串汉字进去，
   `error=2048`、layers/blocks/ents 全 0、退出码 0）。
   > 调用方看到的是「转换成功」，用户看到的是一张空图，**而没有任何地方说过出了事**。
   > **一个看起来成功的回执，比一个失败的回执糟。** */
const FATAL = 128;                         // libredwg 自己的分界线
const ERR_NAMES = Object.entries(Dwg_Error).filter(([, v]) => typeof v === "number");
const decode = (code) => ERR_NAMES.filter(([, v]) => code & v).map(([k]) => k);
/** 输入体积上限。32 位 WASM 内存约 4 GiB，而 DWG 解开后实体结构会膨胀数倍；
 *  256 MiB 已经远超常见户型图，留足余量，比让 WASM 撞到内存边缘再吐栈安全。 */
const MAX_INPUT_BYTES = 256 * 1024 * 1024;
/** 统一的人话出口：stderr 会被 Studio 原样转给用户，这里绝不抛裸栈。 */
const fail = (message, code) => { console.error(message); process.exit(code); };

/* ⚠️ 自己先看一眼文件在不在 —— 不看的话 `readFileSync` 吐的是 node 的栈，
   而**调用方会把 stderr 原样转给用户**（Studio 的 `raw.ts` 就是这么做的，刻意的：
   改写对端的话等于把「版本太新」说成「出错了」）。
   > 一句原样转述出去的错误信息，写得像不像人话，决定了用户看到的是提示还是栈。 */
const inPath = a[inAt + 1], outPath = a[outAt + 1];
if (!inPath || inPath.startsWith("--") || !outPath || outPath.startsWith("--")) fail("用法：--in <x.dwg> --out <y.json>（两个路径都要填完整）", 2);
if (!existsSync(inPath)) fail(`找不到这个文件：${inPath}`, 2);
let st;
try { st = statSync(inPath); } catch { fail(`读不了这个文件：${inPath}`, 2); }
if (!st.isFile()) fail(`输入不是普通文件：${inPath}`, 2);
if (st.size > MAX_INPUT_BYTES) fail(`这份 dwg 有 ${(st.size / 1024 / 1024).toFixed(1)} MiB，超过转换器上限 256 MiB`, 4);

/* 先确认输出目录真的可写，再花时间解析。写不进去不是图纸坏了，按参数 / 文件系统问题报；
   最终落盘仍然走临时文件 + rename，失败时原输出一个字节都不动。 */
const outDir = dirname(outPath);
try {
  const probe = join(outDir, `.dwg2json-write-${process.pid}`);
  const fd = openSync(probe, "wx");
  closeSync(fd);
  unlinkSync(probe);
} catch { fail(`输出目录写不进去：${outDir}`, 2); }

let dwg, buf;
try { dwg = await LibreDwg.create(); } catch { fail("转换器组件启动失败", 4); }
try { buf = readFileSync(inPath); } catch { fail(`读不了这个文件：${inPath}`, 2); }

/* ⚠️ **不走封装的 `dwg_read_data()`** —— 它把 `result.error` 吞掉（见上）。
   `LibreDwg` 是个 Proxy，认不出来的属性直接转给 WASM 实例，所以 `FS` 和
   `dwg_read_file` 都够得着。写进 WASM 的内存文件系统、读、再删掉。
   ⚠️ WASM 里那个文件名固定叫 `tmp.dwg`（封装层用的也是它）—— 它在 WASM 自己的
   内存 FS 里，和盘上无关，不会碰到用户的任何文件。 */
const FS_NAME = "tmp.dwg";
let res;
try {
  dwg.FS.writeFile(FS_NAME, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  res = dwg.dwg_read_file(FS_NAME);
} catch {
  fail("这份 dwg 读不开 —— 多半是文件损坏或不是支持的 DWG", 3);
} finally {
  try { if (dwg.FS.analyzePath(FS_NAME, false).exists) dwg.FS.unlink(FS_NAME); } catch { /* 清理内存文件失败不影响用户结果 */ }
}
const code = Number(res?.error ?? 0);
if (code & Dwg_Error.OUTOFMEM) {
  console.error(`这份 dwg 太大，转换器的内存不够（libredwg 错误码 ${code}：${decode(code).join("+")}）`);
  process.exit(4);
}
if (code >= FATAL) {
  if (res?.data) dwg.dwg_abandon(res.data);
  console.error(`这份 dwg 读不出来（libredwg 错误码 ${code}：${decode(code).join("+")}）`
    + " —— 多半是文件损坏、不是 dwg、或者版本比转换器新");
  process.exit(3);
}
const ptr = res?.data;
if (!ptr) { console.error("这份 dwg 读不开（libredwg 没给出任何数据）"); process.exit(3); }
if (code > 0) {
  warnings.push(`转换器恢复了这份文件（libredwg 错误码 ${code}：${decode(code).join("+")}）`
    + " —— 图能看，但可能有实体丢了或位置不对");
}
const ver = dwg.dwg_get_version_type(ptr), cp = dwg.dwg_get_codepage(ptr);
let converted;
try { converted = dwg.convertEx(ptr); } catch {
  fail("这份 dwg 读不开 —— 多半是文件损坏或不是支持的 DWG", 3);
}
const { database: db, stats } = converted;

let unknown = 0;
/** ⚠️ **`unknown` 是一个数字，没人会去看它由哪些类型组成。**
 *  4003 这个数会让用户以为图读坏了，而其中 1765 个是标注、860 个是填充 ——
 *  两样我们本来就不需要。按类型分开记，让 Studio 那边能说人话。 */
/* quetail-cad-converter#14：必须是无原型字典 —— 异常实体类型若叫 "toString" / "constructor"，
   `(skipped[t] ?? 0) + 1` 会把原型上的原生函数拼成字符串，计数值类型当场坏掉。 */
const skipped = Object.create(null);
const conv = (list) => {
  const out = [];
  for (const e of list ?? []) {
    const r = ent(e);
    if (r) out.push(r);
    else { unknown++; const t = String(e?.type ?? "?"); skipped[t] = (skipped[t] ?? 0) + 1; }
  }
  return out;
};

const layers = (db.tables?.LAYER?.entries ?? []).map((L) => ({
  name: String(L.name), ...(L.off ? { off: true } : {}), ...(L.frozen ? { frozen: true } : {}),
  ...(Number.isFinite(L.colorIndex) ? { color: L.colorIndex } : {}),
}));

/* ⚠️ `*Model_Space` / `*Paper_Space` 这些是**布局**不是块，排掉 —— 不排的话
   模型空间的实体会在 `blocks` 里再出现一次，统计直接翻倍。 */
const blocks = (db.tables?.BLOCK_RECORD?.entries ?? [])
  .filter((b) => b.name && !/^\*/.test(String(b.name)))
  .map((b) => ({ name: String(b.name), ...(b.basePoint ? { base: xy(b.basePoint) } : {}), ents: conv(b.entities) }))
  .filter((b) => b.ents.length > 0);

const ents = conv(db.entities);

const doc = {
  version: 1,
  dwg: { version: String(ver?.hdr ?? ver?.type ?? "?"), codepage: String(cp) },
  layers, blocks, ents,
  stats: {
    entities: ents.length, unknown: unknown + (stats?.unknownEntityCount ?? 0),
    skipped, ...(warnings.length ? { warnings } : {}),
  },
};
const tmpOut = `${outPath}.tmp-${process.pid}`;
try {
  writeFileSync(tmpOut, JSON.stringify(doc));
  renameSync(tmpOut, outPath);
} catch {
  rmSync(tmpOut, { force: true });
  fail(`输出写不进去：${outPath}`, 2);
}
