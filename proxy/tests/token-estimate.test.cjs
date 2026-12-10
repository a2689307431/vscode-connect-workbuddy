#!/usr/bin/env node
// Token 估算的离线单测
//
// 为什么测：估算值直接驱动 Copilot Chat 的「上下文占用」进度条。
// 少算 ThinkingPart / 工具结果会让 agent 模式下严重低估，用户会以为还有空间
// 结果突然爆上下文。参考插件（vizards.deepseek-v4-for-copilot）的 tokens.js
// 把每一种 part 都算进去了，我们照做。
const fs = require('node:fs');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const src = fs.readFileSync('extension.js', 'utf8');

function extractFn(s, name) {
  const at = s.indexOf(`function ${name}`);
  if (at < 0) throw new Error(`找不到 ${name}`);
  let depth = 0;
  for (let i = s.indexOf('{', at); i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') { depth--; if (depth === 0) return s.slice(at, i + 1); }
  }
  throw new Error(`${name} 未闭合`);
}

const fake = `
class LanguageModelTextPart { constructor(v) { this.value = v; } }
class LanguageModelToolCallPart { constructor(id, name, input) { this.callId = id; this.name = name; this.input = input; } }
class LanguageModelToolResultPart { constructor(callId, content) { this.callId = callId; this.content = content; } }
class LanguageModelDataPart { constructor(data, mimeType) { this.data = data; this.mimeType = mimeType; } }
class LanguageModelThinkingPart { constructor(value, id) { this.value = value; this.id = id; } }
const vscode = {
  LanguageModelTextPart, LanguageModelToolCallPart, LanguageModelToolResultPart,
  LanguageModelDataPart, LanguageModelThinkingPart,
};
const log = () => {};
const USAGE_MIME = 'usage';
`;

const body = [
  extractFn(src, 'estimateTokens'),
  extractFn(src, 'safeJson'),
  extractFn(src, 'isThinkingPart'),
  extractFn(src, 'estimateContentTokens'),
].join('\n\n');

const code = `${fake}
${body}
module.exports = {
  estimateTokens, estimateContentTokens, isThinkingPart,
  LanguageModelTextPart, LanguageModelToolCallPart, LanguageModelToolResultPart,
  LanguageModelDataPart, LanguageModelThinkingPart,
};`;

const mod = { exports: {} };
new Function('module', code)(mod);
const {
  estimateTokens, estimateContentTokens,
  LanguageModelTextPart, LanguageModelToolCallPart, LanguageModelToolResultPart,
  LanguageModelDataPart, LanguageModelThinkingPart,
} = mod.exports;

console.log('=== estimateTokens 基线 ===');
ok('空串 → 0', estimateTokens('') === 0);
ok('null → 0', estimateTokens(null) === 0);
ok('纯 ASCII 4 字符 ≈ 1 token', estimateTokens('abcd') === 1, String(estimateTokens('abcd')));
ok('纯中文 3 字 ≈ 2 token', estimateTokens('中文三') === 2, String(estimateTokens('中文三')));
ok('长文本单调递增', estimateTokens('a'.repeat(100)) > estimateTokens('a'.repeat(10)));

console.log('\n=== TextPart ===');
{
  const t = estimateContentTokens([new LanguageModelTextPart('hello world')]);
  ok('有值', t > 0, String(t));
  ok('与直接估算一致', t === estimateTokens('hello world'));
}

console.log('\n=== ToolCallPart ===');
{
  const t = estimateContentTokens([
    new LanguageModelToolCallPart('call_abc', 'readFile', { path: 'a.js' }),
  ]);
  ok('有值', t > 0, String(t));
  ok('包含 callId 长度', t >= estimateTokens('call_abc'));
  ok('包含函数名', t >= estimateTokens('readFile'));
}
{
  // input 无法序列化（循环引用）不能崩
  const circular = {};
  circular.self = circular;
  const t = estimateContentTokens([new LanguageModelToolCallPart('c', 'f', circular)]);
  ok('循环引用的 input 不崩', Number.isFinite(t), String(t));
}

console.log('\n=== ToolResultPart ===');
{
  const t = estimateContentTokens([
    new LanguageModelToolResultPart('call_1', [new LanguageModelTextPart('file content here')]),
  ]);
  ok('有值', t > 0, String(t));
  ok('包含嵌套文本', t >= estimateTokens('file content here'));
}
{
  const big = estimateContentTokens([
    new LanguageModelToolResultPart('c', [new LanguageModelTextPart('x'.repeat(5000))]),
  ]);
  ok('大工具结果确实占很多 token', big > 1000, String(big));
}

console.log('\n=== ★ ThinkingPart（1.0.6 新增精确处理）===');
{
  const t = estimateContentTokens([new LanguageModelThinkingPart('用户想看文件内容。', 'run-1')]);
  ok('有值', t > 0, String(t));
  ok('按 value 长度算，不受 id 影响',
    t === estimateTokens('用户想看文件内容。'),
    `${t} vs ${estimateTokens('用户想看文件内容。')}`);
}
{
  const t = estimateContentTokens([new LanguageModelThinkingPart(['一段', '两段'], 'run-1')]);
  ok('数组形态也能算', t === estimateTokens('一段') + estimateTokens('两段'), String(t));
}
{
  // 关键对比：精确 vs 序列化兜底
  const exact = estimateContentTokens([new LanguageModelThinkingPart('思考内容', 'a-very-long-run-id-uuid-here')]);
  const naive = estimateTokens(JSON.stringify(new LanguageModelThinkingPart('思考内容', 'a-very-long-run-id-uuid-here')));
  ok('精确估算比序列化兜底更小（不虚高）', exact < naive, `exact=${exact} naive=${naive}`);
}

console.log('\n=== DataPart ===');
{
  const usage = estimateContentTokens([
    new LanguageModelDataPart(new Uint8Array(100), 'usage'),
  ]);
  ok('usage part 不计入', usage === 0, String(usage));
}
{
  const img = estimateContentTokens([
    new LanguageModelDataPart(new Uint8Array(500000), 'image/png'),
  ]);
  ok('图片按固定 384 算（不按字节数）', img === 384, String(img));
}
{
  const pdf = estimateContentTokens([
    new LanguageModelDataPart(new Uint8Array(40000), 'application/pdf'),
  ]);
  ok('大文档被封顶', pdf <= 4000, String(pdf));
  ok('大文档仍大于 0', pdf > 0, String(pdf));
}

console.log('\n=== 边界 ===');
ok('空数组 → 0', estimateContentTokens([]) === 0);
ok('null → 0', estimateContentTokens(null) === 0);
ok('数组含 null 不崩', estimateContentTokens([null, undefined]) === 0);
ok('混合 part 求和', (() => {
  const t = estimateContentTokens([
    new LanguageModelTextPart('text'),
    new LanguageModelThinkingPart('think', 'id'),
    new LanguageModelToolCallPart('c', 'f', {}),
  ]);
  return t > 0 && Number.isFinite(t);
})());

console.log('\n=== 源码检查 ===');
ok('不再用 768 那个旧常量', !/image\/.*768/.test(src));
ok('图片常量是 384', /image\/'\)\s*\{\s*total\s*\+=\s*384/.test(src) || /total \+= 384/.test(src));

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
