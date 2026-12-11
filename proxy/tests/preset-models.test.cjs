// 档位预设（快速 / 均衡 / 极致 / Fast / Balanced / Primary / Max）的展示规则单测
//
// 背景（2026-12-12 实测，各 3~4 次路由稳定）：
//   国内站：fast-model「快速」×0.15 → 实际落到 hy4-flash-free（credit=0，免费）
//           balanced-model「均衡」×0.5 / deep-model「极致」×1 → 都落到 hy4
//   国际站：fast-model / balanced-model / primary-model / max-model 是**独立模型**
//           （resp.model 原样返回），不是别名
//
// 由此推出两条必须守住的规则：
//   ① 目录给的倍率对预设是「名义价」，UI 必须标注（否则用户按错倍率选档）
//   ② 预设要排在模型列表最上面 —— VS Code 下拉框按 name 排序，
//      所以必须靠序号徽章，光靠返回顺序没用
const fs = require('fs');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const proxySrc = fs.readFileSync('proxy/workbuddy-proxy.mjs', 'utf8');
const extSrc = fs.readFileSync('extension.js', 'utf8');

function slice(src, startMarker, endMarker, from = 0) {
  const a = src.indexOf(startMarker, from);
  const b = src.indexOf(endMarker, a + startMarker.length);
  if (a < 0 || b < 0) throw new Error(`找不到代码段: ${startMarker} .. ${endMarker}`);
  return src.slice(a, b);
}

// ── 抽出预设常量与函数 ──────────────────────────────────────────────
const code = slice(proxySrc, 'const PRESET_MODEL_IDS = new Set([', '// 照抄 selectCliModels');
const mod = { exports: {} };
new Function('module', code + `
module.exports = {
  PRESET_MODEL_IDS, PRESET_ORDER, PRESET_BADGES, PRESET_OBSERVED_CN,
  isPresetModelId, presetObservedFor,
};
`)(mod);
const {
  PRESET_MODEL_IDS, PRESET_ORDER, PRESET_BADGES, PRESET_OBSERVED_CN,
  isPresetModelId, presetObservedFor,
} = mod.exports;

console.log('=== 预设识别 ===');
for (const id of ['fast-model', 'balanced-model', 'deep-model', 'primary-model', 'max-model']) {
  ok(`是预设：${id}`, isPresetModelId(id) === true);
}
for (const id of ['hy4std', 'hy4flash-free', 'gpt-6-astra', 'auto', 'default-model', 'deepseek-v4.1-flash']) {
  ok(`不是预设：${id}`, isPresetModelId(id) === false);
}

console.log('\n=== 顺序（快速 → 均衡 → 极致/Primary → Max）===');
const byOrder = [...PRESET_MODEL_IDS].sort(
  (a, b) => (PRESET_ORDER.get(a) ?? 99) - (PRESET_ORDER.get(b) ?? 99),
);
ok('fast-model 最前', PRESET_ORDER.get('fast-model') === 0);
ok('balanced-model 第二', PRESET_ORDER.get('balanced-model') === 1);
ok('domestic: 快速 < 均衡 < 极致',
  PRESET_ORDER.get('fast-model') < PRESET_ORDER.get('balanced-model') &&
  PRESET_ORDER.get('balanced-model') < PRESET_ORDER.get('deep-model'));
ok('global: Fast < Balanced < Primary < Max',
  PRESET_ORDER.get('primary-model') > PRESET_ORDER.get('balanced-model') &&
  PRESET_ORDER.get('max-model') >= PRESET_ORDER.get('primary-model'),
  `primary=${PRESET_ORDER.get('primary-model')} max=${PRESET_ORDER.get('max-model')}`);
ok('排序结果前 2 是 fast / balanced',
  byOrder[0] === 'fast-model' && byOrder[1] === 'balanced-model', JSON.stringify(byOrder));

console.log('\n=== 徽章必须能排到 ASCII 名之前（VS Code 按 name 排序）===');
const realNames = [
  'Hy4', 'Hy4 flash', 'MiniMax-M4', 'DeepSeek-V4.1-Flash', 'GLM-5.4',
  'Kimi-K3.1-Pro', 'Space-Bunny', 'Step-5', 'GPT-6-Astra', 'Grok-4.7',
];
const presetNames = ['快速', '均衡', '极致'].map((n, i) => `${PRESET_BADGES[i]} ${n}`);
const all = [...presetNames, ...realNames];
const sorted = [...all].sort((a, b) => a.localeCompare(b));
const topThree = sorted.slice(0, 3);
ok('带徽章的预设占据排序前 3',
  topThree.every((n) => PRESET_BADGES.some((b) => n.startsWith(b))),
  JSON.stringify(topThree));
ok('无徽章的中文名不稳（对照组，解释为什么必须加徽章）', (() => {
  const plain = [...['快速', '均衡', '极致'], ...realNames].sort((a, b) => a.localeCompare(b));
  // 中文名其实会排在最前，但顺序按拼音反转（极致 < 均衡 < 快速）→ 与预期档位顺序相反
  return plain[0] === '极致' && plain[2] === '快速';
})());

console.log('\n=== preset_observed 必须按区域区分 ===');
ok('国内 fast-model 有观测值', presetObservedFor('fast-model', 'cn') === 'hy4-flash-free',
  String(presetObservedFor('fast-model', 'cn')));
ok('国内 balanced-model → hy4', presetObservedFor('balanced-model', 'cn') === 'hy4');
ok('国内 deep-model → hy4', presetObservedFor('deep-model', 'cn') === 'hy4');
ok('国际 fast-model **没有**观测值（独立模型，不是别名）', presetObservedFor('fast-model', 'global') === null);
ok('国际 balanced-model 没有观测值', presetObservedFor('balanced-model', 'global') === null);
ok('国际 max-model 没有观测值', presetObservedFor('max-model', 'global') === null);
ok('观测表里只有国内的三个 id', PRESET_OBSERVED_CN.size === 3, String(PRESET_OBSERVED_CN.size));

console.log('\n=== modelList 里确实置顶 + 打标 ===');
const modelListBody = slice(proxySrc, 'function modelList(region = \'cn\') {', '// ── HTTP 服务');
ok('有排序调用', /data\.sort\(\(a, b\) =>/.test(modelListBody));
ok('排序用 PRESET_ORDER', /PRESET_ORDER\.get\(a\.id\)/.test(modelListBody));
ok('预设加徽章前缀', /PRESET_BADGES\[Math\.min\(presetIdx/.test(modelListBody));
ok('标记 is_preset', /is_preset: true/.test(modelListBody));
ok('preset_observed 走按区域的函数（不是直接查表）',
  /presetObservedFor\(m\.id, region\)/.test(modelListBody) &&
  !/PRESET_OBSERVED\.get/.test(modelListBody));

console.log('\n=== 兜底路径同样处理 ===');
const fallbackBody = slice(proxySrc, '// 兜底路径也用同一套预设置顶规则', '// ── HTTP 服务');
ok('兜底也排序', /ordered = \[\.\.\.list\]\.sort/.test(fallbackBody));
ok('兜底也打标', /is_preset: true/.test(fallbackBody));

console.log('\n=== 扩展侧：倍率拼进模型名（不是 detail）===');
const modelInfoFn = slice(extSrc, 'return chat.map((m) => {', 'maxInputTokens: ctx,');
ok('名字里拼倍率标签', /const multTag = mult === null \? '' : `\$\{isPreset \? '≈' : ''\}×\$\{mult\}`/.test(modelInfoFn));
ok('预设倍率带 ≈（名义价）', /isPreset \? '≈' : ''/.test(modelInfoFn));
ok('预设名字里补真实模型', /const realTag = isPreset/.test(modelInfoFn));
ok('真实模型与倍率用「 · 」连接', /tags\.join\(' · '\)/.test(modelInfoFn));
ok('detail 不再拼倍率（tooltip 只取上下文段）',
  !/detail:.*multLabel/.test(modelInfoFn) && /detail: `\$\{Math\.round\(ctx \/ 1000\)\}k 上下文 · WorkBuddy`/.test(modelInfoFn));

console.log('\n=== 扩展侧：tooltip 说明 ===');
const hintFn = slice(extSrc, 'function modelRateHint(m) {', '/**\n * 思考内容的上报器');
ok('tooltip 里有档位预设说明', /这是「档位预设」/.test(hintFn));
ok('tooltip 引用 preset_observed', /m\.preset_observed/.test(hintFn));
ok('落到免费模型时额外说明', /该模型本身免费/.test(hintFn));

console.log('\n=== 观测值里不能带括号/「免费」（避免名字嵌套括号）===');
for (const [id, v] of PRESET_OBSERVED_CN) {
  ok(`${id} 的观测值无括号`, !/[（）()]/.test(v), v);
  ok(`${id} 的观测值无「免费」`, !v.includes('免费'), v);
}

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
