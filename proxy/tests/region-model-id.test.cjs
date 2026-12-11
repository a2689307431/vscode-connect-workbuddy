// 模型 id 前缀的区域编码（代理 + 扩展两侧的一致性单测）
//
// 为什么值得单测：同一 uin 在国内站和国际站会算出**完全相同的 accountId**
// （workbuddyAccountId = sha256("workbuddy\0" + uin)，不看区域）。
// 如果模型 id 只有 `@<accountId>|<model>`，两区产出的 id 逐字节相同：
//   · VS Code 两个分组里的条目 id 冲突，选中哪个都分不清；
//   · 代理按 id 反查区域只会命中 cn，国际账号的请求发到国内站 → 404 / 计费错号。
// 所以前缀里必须带区域，且**两侧的解析规则必须一模一样**。
// 这里把两个文件里的实现都抽出来，用同一组用例跑一遍。
const fs = require('fs');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

// ── 从代理里抽：REGIONS + encodeAccountModel + parseAccountModel ──────────
const proxySrc = fs.readFileSync('proxy/workbuddy-proxy.mjs', 'utf8');
function slice(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a + startMarker.length);
  if (a < 0 || b < 0) throw new Error(`找不到代码段: ${startMarker} .. ${endMarker}`);
  return src.slice(a, b);
}

const proxyCode =
  // REGIONS 声明单独用正则取（不能按行切：它和 wantsAllRegions 之间隔着上千行）
  /const REGIONS = \[[^\]]*\];/.exec(proxySrc)[0] +
  slice(proxySrc, 'const ACCOUNT_MODEL_RE =', '/**\n * 当前该用哪个账号。');

const proxyMod = { exports: {} };
new Function('module', proxyCode + `
module.exports = { REGIONS, encodeAccountModel, parseAccountModel };
`)(proxyMod);
const { encodeAccountModel, parseAccountModel } = proxyMod.exports;

// ── 从扩展里抽：ACCOUNT_MODEL_RE / SUFFIX_RE / modelIdFromMatch / parse ──
const extSrc = fs.readFileSync('extension.js', 'utf8');
const extCode = slice(
  extSrc,
  'const ACCOUNT_MODEL_RE =',
  '/**\n * 账号所在区域。',
);

const extMod = { exports: {} };
new Function('module', extCode + `
module.exports = { ACCOUNT_MODEL_RE, ACCOUNT_MODEL_SUFFIX_RE, modelIdFromMatch, parseAccountModelId };
`)(extMod);
const { ACCOUNT_MODEL_SUFFIX_RE, modelIdFromMatch, parseAccountModelId } = extMod.exports;

const ID = 'e1a58ed72e26199b3b2b63bc';
const ID2 = 'cb3fa8b0132e37de61fe2526';

console.log('=== 代理：编码 ===');
ok('cn 前缀', encodeAccountModel(ID, 'hy4std', 'cn') === `@cn:${ID}|hy4std`,
  encodeAccountModel(ID, 'hy4std', 'cn'));
ok('global 前缀', encodeAccountModel(ID, 'gpt-6.2-astra', 'global') === `@global:${ID}|gpt-6.2-astra`,
  encodeAccountModel(ID, 'gpt-6.2-astra', 'global'));
ok('不传区域 → 旧形态（兼容）', encodeAccountModel(ID, 'hy4std') === `@${ID}|hy4std`);
ok('非法区域 → 旧形态', encodeAccountModel(ID, 'hy4std', 'mars') === `@${ID}|hy4std`);

console.log('\n=== 代理：解析 ===');
const p1 = parseAccountModel(`@global:${ID}|gpt-6.2-astra`);
ok('带区域可解析', p1?.region === 'global' && p1?.accountId === ID && p1?.model === 'gpt-6.2-astra',
  JSON.stringify(p1));
const p2 = parseAccountModel(`@${ID}|hy4std`);
ok('旧形态 region 为 null', p2?.region === null && p2?.accountId === ID && p2?.model === 'hy4std',
  JSON.stringify(p2));
ok('裸模型名 → null', parseAccountModel('hy4std') === null);
ok('空输入 → null', parseAccountModel('') === null && parseAccountModel(undefined) === null);
ok('accountId 太短 → null', parseAccountModel('@abc|hy4std') === null);

console.log('\n=== 关键：同 id 两区必须产出不同模型 id ===');
const cnId = encodeAccountModel(ID, 'hy4std', 'cn');
const glId = encodeAccountModel(ID, 'hy4std', 'global');
ok('cn / global 模型 id 不同', cnId !== glId, `${cnId}  vs  ${glId}`);
ok('往返后区域正确（cn）', parseAccountModel(cnId)?.region === 'cn');
ok('往返后区域正确（global）', parseAccountModel(glId)?.region === 'global');

console.log('\n=== 模型名本身含 | 或 : 时不能解析错 ===');
const weird = parseAccountModel(`@global:${ID}|vendor|model:v2`);
ok('模型名保留完整', weird?.model === 'vendor|model:v2' && weird?.region === 'global',
  JSON.stringify(weird));

console.log('\n=== 扩展侧解析（必须与代理一致）===');
const e1 = parseAccountModelId(`@global:${ID}|gpt-6.2-astra`);
ok('带区域可解析', e1?.region === 'global' && e1?.accountId === ID && e1?.model === 'gpt-6.2-astra',
  JSON.stringify(e1));
const e2 = parseAccountModelId(`@${ID}|hy4std`);
ok('旧形态 region 为 null', e2?.region === null && e2?.accountId === ID);
ok('裸模型名 → null', parseAccountModelId('hy4std') === null);

console.log('\n=== 扩展侧后缀匹配（state.vscdb 里的整串）===');
const raw = `workbuddy/WorkBuddy · 国际 · 初見/@global:${ID}|gpt-6.2-astra`;
const m = ACCOUNT_MODEL_SUFFIX_RE.exec(raw);
const s = modelIdFromMatch(m);
ok('从整串里解析出区域/账号/模型',
  s?.region === 'global' && s?.accountId === ID && s?.model === 'gpt-6.2-astra', JSON.stringify(s));
ok('head 段可切出来', raw.slice(0, m.index) === 'workbuddy/WorkBuddy · 国际 · 初見/');
ok('旧形态整串也能解析',
  modelIdFromMatch(ACCOUNT_MODEL_SUFFIX_RE.exec(`workbuddy/WorkBuddy · 初見/@${ID}|hy4std`))?.region === null);

console.log('\n=== 两侧对同一串的解析结果必须完全相同 ===');
for (const sample of [`@cn:${ID}|a`, `@global:${ID2}|b`, `@${ID}|c`]) {
  const a = parseAccountModel(sample);
  const b = parseAccountModelId(sample);
  ok(`一致：${sample}`,
    a.region === b.region && a.accountId === b.accountId && a.model === b.model,
    `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
}

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
