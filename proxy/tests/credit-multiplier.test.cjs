// 积分倍率的离线单测（代理侧解析 + 扩展侧展示）
//
// 为什么值得单测：倍率直接关系到用户花多少钱。
// 显示一个错的倍率比不显示更糟（用户会据此选模型），所以解析必须严格。
const fs = require('fs');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

// ── 从代理里抽倍率相关函数 ────────────────────────────────────────
const proxySrc = fs.readFileSync('proxy/workbuddy-proxy.mjs', 'utf8');

function extractBlock(startMarker, endMarker) {
  const a = proxySrc.indexOf(startMarker);
  const b = proxySrc.indexOf(endMarker);
  if (a < 0 || b < 0 || b <= a) throw new Error(`找不到代码段: ${startMarker} .. ${endMarker}`);
  return proxySrc.slice(a, b);
}

const proxyCode = extractBlock(
  'function parseCreditMultiplier',
  // 促销解析之后的边界：到这里为止都是纯函数
  'function activePromotionFor',
) + extractBlock('function activePromotionFor', 'async function refreshModelIds');

const proxyMod = { exports: {} };
new Function('module', proxyCode + `
module.exports = {
  parseCreditMultiplier,
  creditMultiplierLabel,
  parsePromotions,
  isPromotionActive,
  activePromotionFor,
};`)(proxyMod);
const {
  parseCreditMultiplier, creditMultiplierLabel,
  parsePromotions, isPromotionActive, activePromotionFor,
} = proxyMod.exports;

console.log('=== parseCreditMultiplier（上游 credits 字符串）===');
ok('"x0.11 credits" → 0.11', parseCreditMultiplier('x0.11 credits') === 0.11);
ok('"x0.00" → 0（免费）', parseCreditMultiplier('x0.00') === 0);
ok('"x1.62 credits" → 1.62', parseCreditMultiplier('x1.62 credits') === 1.62);
ok('"x0.69" → 0.69', parseCreditMultiplier('x0.69') === 0.69);
ok('大小写不敏感 "X0.5" → 0.5', parseCreditMultiplier('X0.5') === 0.5);
ok('带空格 "x 0.3" → 0.3', parseCreditMultiplier('x 0.3') === 0.3);
ok('"x2.20 credits" → 2.2', parseCreditMultiplier('x2.20 credits') === 2.2);

console.log('\n=== 解析不出来时必须返回 undefined（绝不猜）===');
ok('undefined 输入', parseCreditMultiplier(undefined) === undefined);
ok('null 输入', parseCreditMultiplier(null) === undefined);
ok('数字输入（不是字符串）', parseCreditMultiplier(0.11) === undefined);
ok('空字符串', parseCreditMultiplier('') === undefined);
ok('没有 x 前缀', parseCreditMultiplier('0.11 credits') === undefined);
ok('纯文字', parseCreditMultiplier('free') === undefined);
ok('对象', parseCreditMultiplier({}) === undefined);

console.log('\n=== creditMultiplierLabel ===');
ok('0 → "免费"', creditMultiplierLabel(0) === '免费');
ok('0.11 → "×0.11"', creditMultiplierLabel(0.11) === '×0.11');
ok('1.62 → "×1.62"', creditMultiplierLabel(1.62) === '×1.62');
ok('undefined → 空串', creditMultiplierLabel(undefined) === '');
ok('null → 空串', creditMultiplierLabel(null) === '');
ok('NaN → 空串', creditMultiplierLabel(NaN) === '');

console.log('\n=== parsePromotions（促销条目）===');
{
  const raw = [{
    id: 'p1', kind: 'discount', enabled: true, priority: 200,
    modelIds: ['hy4flash-free'],
    badge: { label: '限时免费', color: '#009273' },
    hover: { textZh: '每日赠送免费额度。' },
    discount: { discountedCredits: '0x', factor: 0, displayMode: 'replace' },
    schedule: { validFrom: '2026-11-16T00:00:00+08:00', validUntil: '2026-12-01T00:00:00+08:00' },
  }];
  const out = parsePromotions(raw);
  ok('解析出 1 条', out.length === 1);
  ok('折后倍率 0（从 "0x" 字符串）', out[0].multiplier === 0, String(out[0].multiplier));
  ok('标签', out[0].label === '限时免费');
  ok('displayMode = replace', out[0].displayMode === 'replace');
  ok('有效起止时间被解析', out[0].from !== null && out[0].until !== null);
}
{
  const factor = parsePromotions([{
    modelIds: ['m'], enabled: true,
    discount: { factor: 0.06 }, // 只有数字 factor
  }]);
  ok('只有 factor 时也能取到 0.06', factor[0].multiplier === 0.06, String(factor[0]?.multiplier));
}
ok('enabled:false 被丢弃', parsePromotions([{ modelIds: ['m'], enabled: false }]).length === 0);
ok('没有 modelIds 被丢弃', parsePromotions([{ enabled: true }]).length === 0);
ok('空数组', parsePromotions([]).length === 0);
ok('非数组', parsePromotions(null).length === 0);
{
  const sorted = parsePromotions([
    { modelIds: ['a'], enabled: true, priority: 1 },
    { modelIds: ['b'], enabled: true, priority: 300 },
  ]);
  ok('按 priority 降序', sorted[0].modelIds[0] === 'b');
}

console.log('\n=== isPromotionActive（★ enabled 不等于生效）===');
{
  // 实测：2026-12-11 拉到的促销 enabled:true 但 validUntil 是 12-01
  const expired = { from: Date.parse('2026-11-16T00:00:00+08:00'), until: Date.parse('2026-12-01T00:00:00+08:00') };
  const now = Date.parse('2026-12-11T00:00:00+08:00');
  ok('已过期 → 不生效', isPromotionActive(expired, now) === false);
  ok('过期前一天 → 生效',
    isPromotionActive(expired, Date.parse('2026-11-30T00:00:00+08:00')) === true);
  ok('开始前一天 → 不生效',
    isPromotionActive(expired, Date.parse('2026-11-15T00:00:00+08:00')) === false);
  ok('恰好到 until 那一刻 → 不生效（含端点外）',
    isPromotionActive(expired, expired.until) === false);
  const openEnded = { from: null, until: null };
  ok('无时间窗口 → 一直生效', isPromotionActive(openEnded, now) === true);
  ok('null 促销 → 不生效', isPromotionActive(null, now) === false);
}

console.log('\n=== activePromotionFor ===');
{
  const active = { modelIds: ['a'], from: null, until: null, label: 'A' };
  const expired = { modelIds: ['a'], from: null, until: 1000, label: 'B' };
  const now = Date.now();
  ok('命中生效促销', activePromotionFor('a', [expired, active])?.label === 'A');
  ok('不相关模型', activePromotionFor('b', [active]) === null);
  ok('全是过期促销 → null', activePromotionFor('a', [expired]) === null);
  ok('空列表', activePromotionFor('a', []) === null);
  ok('非数组', activePromotionFor('a', null) === null);
}

// ── 扩展侧：展示逻辑 ──────────────────────────────────────────────
console.log('\n=== 扩展侧 modelMultiplierLabel / modelRateHint ===');
const extSrc = fs.readFileSync('extension.js', 'utf8');
const extCode = extSrc.slice(
  extSrc.indexOf('function modelMultiplierLabel'),
  extSrc.indexOf('function createThinkingReporter'),
);
const extMod = { exports: {} };
new Function('module', `
function fmtDay(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('zh-CN');
}
${extCode}
module.exports = { modelMultiplierLabel, modelRateHint };
`)(extMod);
const { modelMultiplierLabel, modelRateHint } = extMod.exports;

ok('普通模型显示 ×0.11', modelMultiplierLabel({ credit_multiplier_label: '×0.11' }) === '×0.11');
ok('免费模型显示「免费」', modelMultiplierLabel({ credit_multiplier_label: '免费' }) === '免费');
ok('促销中显示折后价 + 标签',
  modelMultiplierLabel({
    credit_multiplier_label: '×0.11',
    effective_credit_multiplier_label: '免费',
    promotion: { label: '限时免费' },
  }) === '免费（限时免费）');
ok('老代理没字段 → 空串', modelMultiplierLabel({}) === '');
ok('undefined → 空串', modelMultiplierLabel(undefined) === '');

const hintFree = modelRateHint({ credit_multiplier: 0, credits: 'x0.00' });
ok('免费模型 tooltip 提到「不消耗积分」', /不消耗积分/.test(hintFree), hintFree);
ok('免费模型 tooltip 带上游原值', /x0\.00/.test(hintFree));

const hintPaid = modelRateHint({ credit_multiplier: 1.62, credits: 'x1.62 credits' });
ok('付费模型 tooltip 说明是几倍', /1\.62 倍/.test(hintPaid), hintPaid);

const hintPromo = modelRateHint({
  credit_multiplier: 0.11,
  credit_multiplier_label: '×0.11',
  promotion: { label: '限时免费', text: '每日赠送额度', until: '2026-12-01T00:00:00Z' },
  effective_credit_multiplier_label: '免费',
});
ok('促销 tooltip 有标签', /限时免费/.test(hintPromo), hintPromo);
ok('促销 tooltip 有实付价', /实付 免费/.test(hintPromo), hintPromo);
ok('促销 tooltip 有结束时间', /2026/.test(hintPromo), hintPromo);
ok('促销 tooltip 有说明文字', /每日赠送额度/.test(hintPromo), hintPromo);

ok('无倍率信息 → 空串', modelRateHint({}) === '');

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
