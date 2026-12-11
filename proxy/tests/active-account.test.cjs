// 「跨区域唯一当前账号」的纯单测（issue #1 补充点，bbb2b 报的）
//
// 背景：早先每个区域各算一个 `isCurrent`，两区都有账号时会出现**两条**
// `isCurrent: true`。扩展的「切换账号」里有这个早退分支：
//
//     if (pick.isCurrent) { showInformationMessage('已经在用…'); return; }
//
// 于是双区混排后，点国际账号会被当成「已选中」直接返回 —— **切不动**。
// 而且 `/credits`（不带 id）落到 region=cn 的当前账号，底部余额永远是国内那个。
//
// 修法：代理维护**一个**跨区域的 `{id, region}`，落盘到 `<vault>/.active-account.json`。
// 这组用例锁住：状态读写、区域校验、以及「isCurrent 最多一个」这个不变量。
const fs = require('node:fs');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const src = fs.readFileSync('proxy/workbuddy-proxy.mjs', 'utf8');

function slice(startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a + startMarker.length);
  if (a < 0 || b < 0) throw new Error(`找不到代码段: ${startMarker} .. ${endMarker}`);
  return src.slice(a, b);
}

console.log('=== 源码结构（不变量）===');

// ① 必须存在跨区状态模块
ok('有 ACTIVE_FILE 常量（落盘路径）', /const ACTIVE_FILE =/.test(src));
ok('有 activeSelection() 读', /function activeSelection\(\)/.test(src));
ok('有 setActiveSelection() 写', /function setActiveSelection\(sel\)/.test(src));
ok('有 resolveActiveAccount() 解析', /async function resolveActiveAccount\(\)/.test(src));

// ② /accounts 里 isCurrent 必须走跨区唯一解析，不能是「每区各算一个」
const accountsBody = slice("if (p === '/accounts' && req.method === 'GET') {", "if (p === '/credits'");
ok('不再有 currentByRegion（旧的「每区一个」实现）', !/currentByRegion/.test(accountsBody));
ok('isCurrent 用 isActive(a) 判定', /isCurrent: isActive\(a\)/.test(accountsBody));
ok('返回 active 字段', /active: active \? \{ id: active\.id, region: active\.region \}/.test(accountsBody));
ok('只解析一次 active（在 map 之前）', /const active = await resolveActiveAccount\(\)/.test(accountsBody));

// ③ /accounts/select 必须落盘
const selectBody = slice("if (p === '/accounts/select' && req.method === 'POST') {", "if (p === '/auth/start'");
ok('切换时写跨区状态', /setActiveSelection\(\{ id, region \}\)/.test(selectBody));
ok('清除时也清跨区状态', /setActiveSelection\(null\)/.test(selectBody));
ok('返回 active 给客户端', /active: activeSelection\(\)/.test(selectBody));

// ④ /credits 不带 id 时跟随跨区当前账号
const creditsBody = slice("if (p === '/credits' && req.method === 'GET') {", "// 每日签到：查今日状态");
ok('不带 id 时走 resolveActiveAccount()', /const active = await resolveActiveAccount\(\)/.test(creditsBody));
ok('用 active.region 决定区域', /region = active\?\.region \|\| 'cn'/.test(creditsBody));
ok('用 active.id 作为账号', /if \(active\) accountId = active\.id/.test(creditsBody));

// ⑤ 扩展侧早退必须连区域一起比
const extSrc = fs.readFileSync('extension.js', 'utf8');
ok('cmdSwitchAccount 的早退连区域一起比',
  /if \(pick\.isCurrent && pick\.region === trackedRegion\)/.test(extSrc));

console.log('\n=== setActiveSelection 的行为（真跑）===');
// 抽出来单独跑：它只依赖 fs / path / log / VAULT_ROOT
const code = slice('const ACTIVE_FILE =', 'async function resolveActiveAccount()');
const tmpDir = require('node:path').join(require('node:os').tmpdir(), `wb-active-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });
const vaultRoot = tmpDir.replace(/\\/g, '\\\\');

const mod = { exports: {} };
new Function('module', 'require', 'VAULT_ROOT', 'REGIONS', 'log', 'fs', 'path',
  code + `\nmodule.exports = { activeSelection, setActiveSelection, ACTIVE_FILE };`
)(
  mod,
  require,
  tmpDir,
  ['cn', 'global'],
  () => {},
  fs,
  require('node:path'),
);
const { activeSelection, setActiveSelection, ACTIVE_FILE } = mod.exports;

ok('初始状态：null', activeSelection() === null);
ok('ACTIVE_FILE 在 vault 根（不在 cn/ 或 global/ 子目录）',
  ACTIVE_FILE.includes('.active-account.json') &&
  !/\\(cn|global)\\/.test(ACTIVE_FILE), ACTIVE_FILE);

setActiveSelection({ id: 'acc-global-1', region: 'global' });
ok('写入后可读回', activeSelection()?.id === 'acc-global-1' && activeSelection()?.region === 'global',
  JSON.stringify(activeSelection()));
ok('落盘文件存在', fs.existsSync(ACTIVE_FILE));
const saved = JSON.parse(fs.readFileSync(ACTIVE_FILE, 'utf8'));
ok('落盘内容是 {id, region, at}', saved.id === 'acc-global-1' && saved.region === 'global' && typeof saved.at === 'number',
  JSON.stringify(saved));

console.log('\n=== 非法输入必须被拒（不能写坏状态）===');
setActiveSelection({ id: 'x', region: 'mars' });
ok('非法 region → 清成 null', activeSelection() === null);
setActiveSelection({ id: '', region: 'cn' });
ok('空 id → null', activeSelection() === null);
setActiveSelection({ region: 'cn' });
ok('缺 id → null', activeSelection() === null);
setActiveSelection(null);
ok('显式 null → null 且文件被删', activeSelection() === null && !fs.existsSync(ACTIVE_FILE));

setActiveSelection({ id: 'acc-cn-1', region: 'cn' });
ok('cn 账号也能存', activeSelection()?.region === 'cn');
setActiveSelection(null);
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
