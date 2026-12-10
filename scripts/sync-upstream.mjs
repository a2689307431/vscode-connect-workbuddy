#!/usr/bin/env node
/**
 * 上游同步：把 THIRD-PARTY 注释块拼到新的 host-heartbeat 文件头部。
 *
 *   node scripts/sync-upstream.mjs <新版本号> <新文件名> [--dry]
 *
 * 例：
 *   npm pack dsh-connect-workbuddy@5.38.14 --pack-destination _up
 *   tar -xzf _up/dsh-connect-workbuddy-5.38.14.tgz -C _up
 *   node scripts/sync-upstream.mjs 5.38.14 host-heartbeat-Bl3nEc1L.js
 *
 * 做四件事：
 *   ① 取现有 lib/host-heartbeat-*.js 头部的 THIRD-PARTY 注释块
 *   ② 把里面的版本号和文件名换成新的
 *   ③ 拼到新文件前面，写进 lib/
 *   ④ 更新 lib/package.json（version / file / sha256）
 *
 * ⚠️ 三道断言是重点，别看它啰嗦：
 *   注释块少个结尾符号 → 整个文件变注释 → 运行时 ReferenceError，
 *   而且报错信息完全指不到这里（会显示「xxx is not defined」）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, 'lib');

const [, , NEW_VER, NEW_FILE, ...flags] = process.argv;
const DRY = flags.includes('--dry');

if (!NEW_VER || !NEW_FILE) {
  console.error('用法: node scripts/sync-upstream.mjs <版本号> <新文件名> [--dry]');
  console.error('例:   node scripts/sync-upstream.mjs 5.38.14 host-heartbeat-Bl3nEc1L.js');
  process.exit(2);
}
if (!/^host-heartbeat-.*\.js$/.test(NEW_FILE)) {
  console.error('文件名必须形如 host-heartbeat-XXXX.js');
  process.exit(2);
}

// ── 找现有文件 ──────────────────────────────────────────────────────
const existing = fs.readdirSync(LIB).filter((n) => /^host-heartbeat-.*\.js$/.test(n));
if (existing.length !== 1) {
  console.error(`lib/ 里应该有且只有一个 host-heartbeat 文件，实际 ${existing.length} 个：`);
  existing.forEach((n) => console.error('  ' + n));
  process.exit(1);
}
const OLD_FILE = existing[0];
const oldSrc = fs.readFileSync(path.join(LIB, OLD_FILE), 'utf8');

// ── ① 取注释块 ──────────────────────────────────────────────────────
if (!oldSrc.startsWith('/*')) {
  console.error(`✗ ${OLD_FILE} 不是以注释块开头，没法取 THIRD-PARTY 头部`);
  process.exit(1);
}
const end = oldSrc.indexOf('*/');
if (end < 0) {
  console.error(`✗ ${OLD_FILE} 里找不到注释块的结尾`);
  process.exit(1);
}
const header = oldSrc.slice(0, end + 2);

// ── ② 断言：头部完整 ────────────────────────────────────────────────
if (!header.endsWith('*/')) {
  console.error('✗ 截出来的头部不以 */ 结尾（这会把整个文件变成注释）');
  process.exit(1);
}
if (!header.includes('THIRD-PARTY')) {
  console.error('✗ 头部里没有 THIRD-PARTY 字样，可能取错了块');
  process.exit(1);
}

// ── ③ 换版本号 / 文件名 ─────────────────────────────────────────────
let newHeader = header;
const oldVerMatch = /\(v\d+\.\d+\.\d+[^)]*\)/.exec(header);
if (oldVerMatch) {
  newHeader = newHeader.replace(oldVerMatch[0], `(v${NEW_VER})`);
} else {
  console.warn('⚠ 头部里没找到 (vX.Y.Z) 形式的版本号，跳过版本替换');
}
newHeader = newHeader.replace(new RegExp(`lib/${OLD_FILE.replace(/\./g, '\\.')}`, 'g'),
  `lib/${NEW_FILE}`);

if (newHeader === header) {
  console.warn('⚠ 头部内容没有变化，确认版本号和文件名都对吗？');
}

// ── ④ 读新文件 ──────────────────────────────────────────────────────
const srcCandidates = [
  path.join(ROOT, '_up', 'package', 'lib', NEW_FILE),
  path.join(LIB, NEW_FILE),
];
const srcPath = srcCandidates.find((p) => fs.existsSync(p));
if (!srcPath) {
  console.error('✗ 找不到新模块，试过：');
  srcCandidates.forEach((p) => console.error('  ' + p));
  console.error('  先 npm pack + tar -xzf 解到 _up/package/lib/');
  process.exit(1);
}
const newSrc = fs.readFileSync(srcPath, 'utf8');

// 新文件自身不该带注释头（是打包产物）
if (newSrc.trimStart().startsWith('/*')) {
  console.warn('⚠ 新文件自己也以注释块开头，拼接后会出现两个头，检查一下');
}

// ── ⑤ 拼接 + 断言「紧跟 import」──────────────────────────────────────
const out = `${newHeader}\n${newSrc}`;
const afterHeader = out.slice(newHeader.length).replace(/^\s+/, '');
if (!/^(import|export|const|let|var|function|class|\/\/|\/\*)/.test(afterHeader)) {
  console.error('✗ 拼接后头部后面不是代码，注释块可能没闭合：');
  console.error('  ' + JSON.stringify(afterHeader.slice(0, 120)));
  process.exit(1);
}

// ── ⑥ 写文件 ────────────────────────────────────────────────────────
const sha256 = crypto.createHash('sha256').update(Buffer.from(out, 'utf8')).digest('hex');

if (DRY) {
  console.log('[dry] 不写盘。预览：');
  console.log(`  旧文件: ${OLD_FILE}`);
  console.log(`  新文件: ${NEW_FILE}`);
  console.log(`  头部   : ${header.length} → ${newHeader.length} 字符`);
  console.log(`  新 sha : ${sha256}`);
} else {
  const target = path.join(LIB, NEW_FILE);
  fs.writeFileSync(target, out, 'utf8');
  console.log(`✓ 写出 lib/${NEW_FILE}（${out.length} 字符）`);

  // 删旧的（只有名字不同才删）
  if (OLD_FILE !== NEW_FILE) {
    fs.unlinkSync(path.join(LIB, OLD_FILE));
    console.log(`✓ 删除 lib/${OLD_FILE}`);
  }

  // 更新 lib/package.json
  const pkgPath = path.join(LIB, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.upstream = {
    package: 'dsh-connect-workbuddy',
    version: NEW_VER,
    file: NEW_FILE,
    sha256,
  };
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  console.log('✓ 更新 lib/package.json');
  console.log(`  version: ${NEW_VER}`);
  console.log(`  sha256 : ${sha256}`);
}

// ── ⑦ 打印关键真名的别名，一眼看上游有没有换短名 ────────────────────
const at = out.lastIndexOf('export {');
if (at > 0) {
  const stmt = out.slice(at, out.indexOf('}', at));
  const aliases = new Map();
  for (const m of stmt.matchAll(/([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g)) {
    aliases.set(m[1], m[2]);
  }
  console.log(`\n导出别名 ${aliases.size} 个。关键真名（变了就要看 proxy 的 legacy 兜底）：`);
  for (const k of ['WorkBuddyCredentialStore', 'WorkBuddyUpstreamClient',
    'FALLBACK_WORKBUDDY_MODELS', 'FALLBACK_WORKBUDDY_MODELS_GLOBAL',
    'workbuddyAccountId', 'prepareChatBody', 'perturbChannelFingerprints',
    'isCredentialRejectedError']) {
    console.log(`  ${k.padEnd(38)} → ${aliases.get(k) || '❌ 缺失'}`);
  }
}

console.log('\n下一步：');
console.log('  node scripts/check-upstream.mjs --verify-only   # sha256');
console.log('  node -e "import(\'./lib/' + NEW_FILE + '\')"        # 真加载');
console.log('  node proxy/workbuddy-proxy.mjs --selftest       # 幽灵 id');
