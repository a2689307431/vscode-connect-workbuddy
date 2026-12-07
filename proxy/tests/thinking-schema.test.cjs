// 思考档位配置的离线单测（schema 构造 + 优先级读取）
const fs = require('fs');

// 从 extension.js 里抽出纯函数段来测（不依赖 vscode 模块）
const src = fs.readFileSync('extension.js', 'utf8');
const start = src.indexOf('const EFFORT_LABELS');
const end = src.indexOf('function createThinkingReporter');
if (start < 0 || end < 0) throw new Error('找不到被测代码段');

const mod = { exports: {} };
new Function('module', src.slice(start, end) + '\nmodule.exports = { buildThinkingSchema, readConfiguredEffort };')(mod);
const { buildThinkingSchema, readConfiguredEffort } = mod.exports;

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

console.log('=== schema 构造 ===');
{
  const s = buildThinkingSchema({
    reasoning_effort_supported: ['low', 'high', 'max'],
    reasoning_effort_default: 'high',
    can_disable_thinking: true,
  });
  ok('可停用的模型有 schema', !!s);
  ok('含 none 档', s.properties.reasoningEffort.enum[0] === 'none');
  ok('默认取「标准」(high)', s.properties.reasoningEffort.default === 'high', s.properties.reasoningEffort.default);
  ok('标签本地化', s.properties.reasoningEffort.enumItemLabels.includes('轻量'));
  ok('每个档位都有说明', s.properties.reasoningEffort.enumDescriptions.every((d) => d && d.length));
}
{
  const s = buildThinkingSchema({
    reasoning_effort_supported: ['low', 'high'],
    reasoning_effort_default: 'high',
    can_disable_thinking: false,
  });
  ok('不可停用 → 无 none', !s.properties.reasoningEffort.enum.includes('none'));
}
{
  const s = buildThinkingSchema({
    reasoning_effort_supported: ['medium', 'xhigh'],
    reasoning_effort_default: 'medium',
    can_disable_thinking: false,
  });
  ok('没有 high 时退回 defaultEffort', s.properties.reasoningEffort.default === 'medium', s.properties.reasoningEffort.default);
}
ok('无 reasoning 能力 → undefined', buildThinkingSchema({ reasoning_effort_supported: null }) === undefined);
ok('空数组 → undefined', buildThinkingSchema({ reasoning_effort_supported: [] }) === undefined);
ok('字段缺失 → undefined', buildThinkingSchema({}) === undefined);

console.log('\n=== readConfiguredEffort 优先级 ===');
ok('modelOptions 最高', readConfiguredEffort({
  modelOptions: { reasoningEffort: 'max' },
  configuration: { reasoningEffort: 'low' },
}) === 'max');
ok('modelConfiguration 次之', readConfiguredEffort({
  modelConfiguration: { reasoningEffort: 'medium' },
  configuration: { reasoningEffort: 'low' },
}) === 'medium');
ok('configuration 兜底', readConfiguredEffort({ configuration: { reasoningEffort: 'low' } }) === 'low');
ok('都没有 → undefined', readConfiguredEffort({}) === undefined);
ok('options 为 undefined 不崩', readConfiguredEffort(undefined) === undefined);
ok('空白串 → undefined', readConfiguredEffort({ configuration: { reasoningEffort: '  ' } }) === undefined);

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
