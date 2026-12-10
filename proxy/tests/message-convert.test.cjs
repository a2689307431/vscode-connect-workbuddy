#!/usr/bin/env node
// 消息转换的离线单测（VS Code → OpenAI）
//
// 重点守住 1.0.6 新增的两件事：
//   ① 历史 assistant 消息里的 LanguageModelThinkingPart 要回填成 reasoning_content
//      （否则模型看不到自己上一轮怎么想的，思考风格会漂移 —— 实测中文占比 6% → 19%）
//   ② 旧版 VS Code 没有 LanguageModelThinkingPart 时不能炸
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

// 造一个最小的假 vscode 模块
const fakeVscode = `
class LanguageModelTextPart { constructor(v) { this.value = v; } }
class LanguageModelToolCallPart { constructor(id, name, input) { this.callId = id; this.name = name; this.input = input; } }
class LanguageModelToolResultPart {
  constructor(callId, content) { this.callId = callId; this.content = content; }
}
class LanguageModelDataPart {
  constructor(data, mimeType) { this.data = data; this.mimeType = mimeType; }
}
class LanguageModelThinkingPart {
  constructor(value, id) { this.value = value; this.id = id; }
}
const LanguageModelChatMessageRole = { User: 1, Assistant: 2 };
const ROLE_SYSTEM = 3;
const vscode = {
  LanguageModelTextPart,
  LanguageModelToolCallPart,
  LanguageModelToolResultPart,
  LanguageModelDataPart,
  LanguageModelThinkingPart,
  LanguageModelChatMessageRole,
};
const log = () => {};
`;

const body = [
  extractFn(src, 'mapRole'),
  extractFn(src, 'isDataPart'),
  extractFn(src, 'isThinkingPart'),
  extractFn(src, 'buildContent'),
  extractFn(src, 'toOpenAIMessages'),
].join('\n\n');

const code = `
${fakeVscode}
${body}
module.exports = {
  toOpenAIMessages, mapRole, isThinkingPart, isDataPart,
  LanguageModelTextPart, LanguageModelThinkingPart, LanguageModelToolCallPart,
  LanguageModelToolResultPart, LanguageModelChatMessageRole,
};
`;

const mod = { exports: {} };
new Function('module', code)(mod);
const {
  toOpenAIMessages, mapRole, isThinkingPart,
  LanguageModelTextPart, LanguageModelThinkingPart, LanguageModelToolCallPart,
  LanguageModelToolResultPart, LanguageModelChatMessageRole,
} = mod.exports;

const P = (v) => new LanguageModelTextPart(v);
const T = (v, id) => new LanguageModelThinkingPart(v, id);
const msg = (role, parts) => ({ role, content: parts });

console.log('=== mapRole ===');
ok('User → user', mapRole(LanguageModelChatMessageRole.User) === 'user');
ok('Assistant → assistant', mapRole(LanguageModelChatMessageRole.Assistant) === 'assistant');
ok('System(3) → system', mapRole(3) === 'system');

console.log('\n=== isThinkingPart ===');
ok('ThinkingPart 认出', isThinkingPart(T('x', 'id1')) === true);
ok('TextPart 不是', isThinkingPart(P('x')) === false);
ok('null 不是', isThinkingPart(null) === false);

console.log('\n=== 基本转换 ===');
{
  const out = toOpenAIMessages([msg(LanguageModelChatMessageRole.User, [P('你好')])]);
  ok('单条用户消息', out.length === 1 && out[0].role === 'user' && out[0].content === '你好');
}
{
  const out = toOpenAIMessages([msg(LanguageModelChatMessageRole.Assistant, [P('回答')])]);
  ok('assistant 正文', out[0].role === 'assistant' && out[0].content === '回答');
  ok('没有思考时不带 reasoning_content', out[0].reasoning_content === undefined);
}

console.log('\n=== ★ 历史思考回填（1.0.6 核心）===');
{
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.User, [P('写个函数')]),
    msg(LanguageModelChatMessageRole.Assistant, [
      T('用户想要一个 Python 函数。用标准库最稳妥。', 'run-1'),
      P('好的，这是代码：'),
    ]),
  ]);
  const a = out.find((m) => m.role === 'assistant');
  ok('assistant 带上了 reasoning_content', typeof a.reasoning_content === 'string', String(a.reasoning_content));
  ok('思考内容完整', a.reasoning_content === '用户想要一个 Python 函数。用标准库最稳妥。');
  ok('正文不受影响', a.content === '好的，这是代码：');
}
{
  // 多个 thinking part（一个回答里有多个思考块）要拼接
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.Assistant, [
      T('第一段思考。', 'run-1'),
      P('中间正文'),
      T('第二段思考。', 'run-2'),
    ]),
  ]);
  ok('多个思考块拼接', out[0].reasoning_content === '第一段思考。第二段思考。',
    JSON.stringify(out[0].reasoning_content));
}
{
  // value 是数组形态（某些 VS Code 版本）
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.Assistant, [T(['一段', '两段'], 'run-1')]),
  ]);
  ok('数组形态的思考内容', out[0].reasoning_content === '一段两段', JSON.stringify(out[0].reasoning_content));
}
{
  // 只有思考没有正文的 assistant 消息不能丢
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.Assistant, [T('只有思考', 'run-1')]),
  ]);
  ok('只有思考的 assistant 消息被保留', out.length === 1 && out[0].role === 'assistant');
  ok('内容为空字符串', out[0].content === '');
  ok('带 reasoning_content', out[0].reasoning_content === '只有思考');
}
{
  // 纯空白的思考不传（某些模型会拒绝）
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.Assistant, [T('   \n  ', 'run-1'), P('正文')]),
  ]);
  ok('纯空白思考不带上', out[0].reasoning_content === undefined, JSON.stringify(out[0].reasoning_content));
}
{
  // 用户消息里的 thinking part 不该变成 reasoning_content
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.User, [P('hi'), T('不该出现', 'x')]),
  ]);
  ok('用户消息不带 reasoning_content', out[0].reasoning_content === undefined);
}

console.log('\n=== 工具调用 / 结果 ===');
{
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.Assistant, [
      P('我来查一下'),
      new LanguageModelToolCallPart('call_1', 'readFile', { path: 'a.js' }),
    ]),
    msg(LanguageModelChatMessageRole.User, [
      new LanguageModelToolResultPart('call_1', [P('文件内容')]),
    ]),
  ]);
  const a = out.find((m) => m.role === 'assistant');
  ok('assistant 带 tool_calls', Array.isArray(a.tool_calls) && a.tool_calls.length === 1);
  ok('函数名正确', a.tool_calls[0].function.name === 'readFile');
  ok('参数是 JSON 字符串', JSON.parse(a.tool_calls[0].function.arguments).path === 'a.js');
  const t = out.find((m) => m.role === 'tool');
  ok('tool 结果消息', t && t.tool_call_id === 'call_1' && t.content === '文件内容');
}
{
  // 思考 + 工具调用共存
  const out = toOpenAIMessages([
    msg(LanguageModelChatMessageRole.Assistant, [
      T('我需要读文件。', 'run-1'),
      new LanguageModelToolCallPart('call_1', 'readFile', {}),
    ]),
  ]);
  ok('思考与工具调用同时保留',
    out[0].reasoning_content === '我需要读文件。' && out[0].tool_calls.length === 1);
}

console.log('\n=== 边界 ===');
ok('空消息数组', toOpenAIMessages([]).length === 0);
{
  const out = toOpenAIMessages([msg(LanguageModelChatMessageRole.User, [])]);
  ok('空 content 的 user 消息被丢弃', out.length === 0);
}
{
  const out = toOpenAIMessages([msg(LanguageModelChatMessageRole.Assistant, [])]);
  ok('空 content 的 assistant 被丢弃', out.length === 0);
}

console.log('\n=== 源码检查：system 角色始终保留 ===');
ok('mapRole 覆盖 System', /if \(role === ROLE_SYSTEM\) return 'system'/.test(src));

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
