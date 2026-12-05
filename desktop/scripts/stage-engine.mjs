// stage-engine.mjs — 把 Rust 引擎产物放进 `engine/`，供 electron-builder 的
// `extraResources` 打进安装包（落地路径 `<install>/resources/engine/`）。
//
// 为什么不直接让 extraResources 指向 `../target/release`：
//   · electron-builder 的 `from` 不认应用根以外的路径，
//   · 且 target/release 里堆着 .d / .pdb / 增量目录，全打进去安装包白白胖几十 MB。
// 所以先在应用根下攒一个只含 exe 的干净目录，再整体拷。
//
// 用法：
//   node scripts/stage-engine.mjs                 # 默认 ../target/release
//   node scripts/stage-engine.mjs --profile debug
//   node scripts/stage-engine.mjs --exe <path>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const ENGINE_DIR = path.join(APP_ROOT, 'engine');
const EXE_NAME = 'llm-gateway-rust.exe';

const argv = process.argv.slice(2);
const argValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '';
};

const profile = argValue('--profile') || 'release';
const explicit = argValue('--exe');

const candidates = explicit
  ? [path.resolve(explicit)]
  : [
      path.resolve(APP_ROOT, '..', 'target', profile, EXE_NAME),
      path.resolve(ENGINE_DIR, EXE_NAME),
    ];

const src = candidates.find((p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
});

if (!src) {
  console.error('未找到 Rust 引擎产物。查找过：');
  for (const c of candidates) console.error('  ' + c);
  console.error('\n请先在 llm-gateway-rust 里 `cargo build --release`，或用 --exe 指定路径。');
  process.exit(1);
}

const stat = fs.statSync(src);
if (stat.size < 300 * 1024) {
  // 太小几乎肯定是本机构建中途失败的产物；宁可停下也不发坏包
  console.error(`产物只有 ${stat.size} 字节，疑似构建不完整：${src}`);
  process.exit(1);
}

fs.mkdirSync(ENGINE_DIR, { recursive: true });
const dest = path.join(ENGINE_DIR, EXE_NAME);
fs.copyFileSync(src, dest);
console.log(`已就位：${dest}（${(stat.size / 1024 / 1024).toFixed(2)} MB，来自 ${src}）`);
