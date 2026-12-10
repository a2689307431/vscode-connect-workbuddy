#!/usr/bin/env node
// 思考上报的离线单测（1.0.6 起逐 delta 上报）
//
// 为什么必须测：这里决定了用户能不能看到完整的思考过程。
// 1.0.5 攒批 80 字符 → 2001 个 delta 被压成 99 块，用户明确反馈
// 「思考块特别少，感觉并没有全部呈现出来」。所以现在要求：
//   ① 每个非空白 delta 都要产生一次上报（一个字符都不能少）
//   ② 连续思考共用一个 runId（否则界面碎成一串「Thought for 1s」）
//   ③ 正文 / 工具调用 / usage 会打断当前块，下一段思考另起新 id
//   ④ 纯空白 delta 丢弃，但**不影响** runId 的连续性
const fs = require('fs');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

// ── 从 extension.js 抽出 createThinkingReporter ─────────────────────
const src = fs.readFileSync('extension.js', 'utf8');
const start = src.indexOf('function createThinkingReporter');
if (start < 0) throw new Error('找不到 createThinkingReporter');
// 找到函数结尾（配平花括号）
function extractFn(s, at) {
  let depth = 0;
  let i = s.indexOf('{', at);
  for (; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') {
      depth--;
      if (depth === 0) return s.slice(at, i + 1);
    }
  }
  throw new Error('函数未闭合');
}
const fnSrc = extractFn(src, start);

// 用一个假的 progress + 假 crypto 跑
const harness = `
let seq = 0;
const crypto = { randomUUID: () => 'run-' + (++seq) };
const reported = [];
const progress = { report: (p) => reported.push(p) };
class FakeThinkingPart {
  constructor(text, id) { this.text = text; this.id = id; }
}
// 忠实模拟真实的 reportThinking：它也有一道「纯空白不报」的兜底。
// 注意 createThinkingReporter 会把空白混进下一次带内容的调用里，
// 所以这道兜底只在「整轮都是空白」时才真正生效。
function reportThinking(progress, text, runId) {
  if (!text || !text.trim()) return;
  progress.report(new FakeThinkingPart(text, runId));
}
${fnSrc}
module.exports = { createThinkingReporter, reported, FakeThinkingPart };
`;

const mod = { exports: {} };
new Function('module', harness)(mod);
const { createThinkingReporter, reported } = mod.exports;

function fresh() {
  reported.length = 0;
  return createThinkingReporter({ report: (p) => reported.push(p) });
}

console.log('=== 逐个 delta 上报（核心：不能少）===');
{
  const r = fresh();
  const deltas = ['用户', '想', '要', '一个', '函数'];
  for (const d of deltas) r.feedThinking(d);
  ok('5 个 delta → 5 次上报', reported.length === 5, `实际 ${reported.length}`);
  ok('内容拼接后完整', reported.map((p) => p.text).join('') === deltas.join(''));
}
{
  // 模拟实测：2001 个 delta
  const r = fresh();
  for (let i = 0; i < 2001; i++) r.feedThinking('x');
  ok('2001 个 delta → 2001 次上报（不再攒批）', reported.length === 2001, `实际 ${reported.length}`);
}
{
  const r = fresh();
  for (let i = 0; i < 1205; i++) r.feedThinking('思考');
  ok('1205 个 delta → 1205 次上报', reported.length === 1205, `实际 ${reported.length}`);
}

console.log('\n=== runId：连续思考共用同一个 ===');
{
  const r = fresh();
  r.feedThinking('a');
  r.feedThinking('b');
  r.feedThinking('c');
  const ids = new Set(reported.map((p) => p.id));
  ok('3 个 delta 共用 1 个 runId', ids.size === 1, `实际 ${ids.size} 个`);
  ok('runId 非空', [...ids][0] && [...ids][0] !== '');
}

console.log('\n=== runId：正文打断后另起一块 ===');
{
  const r = fresh();
  r.feedThinking('思考1');
  r.feedThinking('思考2');
  const firstId = reported[0].id;
  r.endThinkingRun();          // 正文出现
  r.feedThinking('思考3');
  const lastId = reported[reported.length - 1].id;
  ok('打断后 runId 变了', firstId !== lastId, `${firstId} vs ${lastId}`);
  ok('前半段仍是同一个 id', reported[0].id === reported[1].id);
}
{
  const r = fresh();
  r.feedThinking('A');
  r.endThinkingRun();
  r.feedThinking('B');
  r.endThinkingRun();
  r.feedThinking('C');
  const ids = reported.map((p) => p.id);
  ok('三次打断 → 三个不同 runId', new Set(ids).size === 3, JSON.stringify(ids));
}

console.log('=== 纯空白：不能丢字符（段落换行全靠它）===');
{
  const r = fresh();
  r.feedThinking('开头');
  const idBefore = reported[0].id;
  r.feedThinking('   ');        // 纯空白：暂存
  r.feedThinking('\n\n');       // 纯空白：继续暂存
  r.feedThinking('结尾');       // 真内容来了 → 空白 + 内容一起发
  ok('空白并入下一次上报（不是丢掉）', reported.length === 2, `实际 ${reported.length}`);
  ok('空白不打断 runId', reported[1].id === idBefore, `${idBefore} vs ${reported[1].id}`);
  // ⚠️ 真实 reportThinking 会把「纯空白」的最后一道坎过滤掉，
  //    但这里 pendingWs 是跟真内容一起传的，不会被砍。
  ok('拼接后字符一个不少',
    reported.map((p) => p.text).join('') === '开头   \n\n结尾',
    JSON.stringify(reported.map((p) => p.text).join('')));
}
{
  const r = fresh();
  r.feedThinking('   ');
  r.feedThinking('\n');
  ok('全是空白 → 一次都不报', reported.length === 0);
  ok('全是空白时 taken() 为 false', r.taken() === false);
}
{
  // 尾部空白：被打断时丢掉，避免块尾一堆空行
  const r = fresh();
  r.feedThinking('内容');
  r.feedThinking('\n\n\n');
  const before = reported.length;
  r.endThinkingRun();
  const joined = reported.map((p) => p.text).join('');
  ok('块尾空白不进入上报内容', joined === '内容', JSON.stringify(joined));
  ok('endThinkingRun 自己不上报', reported.length === before);
}

console.log('\n=== 边界 ===');
{
  const r = fresh();
  r.feedThinking('');
  r.feedThinking(null);
  r.feedThinking(undefined);
  ok('空 / null / undefined 都不报', reported.length === 0);
}
{
  const r = fresh();
  r.feedThinking('a');
  ok('taken() 为 true', r.taken() === true);
}
{
  // 前后带空格的正常内容不能被 trim 掉
  const r = fresh();
  r.feedThinking(' the ');
  r.feedThinking('cat');
  ok('带空格的内容原样保留', reported[0].text === ' the ', JSON.stringify(reported[0].text));
  ok('拼接后不会粘成一个词', reported.map((p) => p.text).join('') === ' the cat');
}
{
  // endThinkingRun 在没思考时调用不应报错
  const r = fresh();
  r.endThinkingRun();
  r.endThinkingRun();
  ok('空转 endThinkingRun 不报错', reported.length === 0);
  r.feedThinking('之后');
  ok('之后还能正常上报', reported.length === 1);
}

console.log('\n=== 不变量：字符数 == 全部非空 delta 的字符 ===');
{
  const r = fresh();
  // 中间的空白会跟后续内容一起发；末尾的空白被 endThinkingRun 丢掉
  const seq = ['a', ' ', 'b', '\n', '', 'c', '  ', 'd'];
  let expectParts = 0;
  let expectChars = 0;
  for (const s of seq) {
    r.feedThinking(s);
    if (s && s.trim()) expectParts++;
    expectChars += (s || '').length;
  }
  const joined = reported.map((p) => p.text).join('');
  ok(`非空白 delta ${expectParts} 个 → 上报 ${reported.length} 次`, reported.length === expectParts);
  ok(`字符数 ${expectChars} → 上报 ${joined.length}（一个不能少）`, joined.length === expectChars,
    JSON.stringify(joined));
}

console.log('\n=== 源码层面：确认没有残留攒批常量 ===');
ok('代码里已无 THINK_FLUSH_CHARS', !src.includes('THINK_FLUSH_CHARS'));
ok('feedThinking 里没有 buf 累加', !/feedThinking[\s\S]{0,300}buf\s*\+=/.test(src));

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
