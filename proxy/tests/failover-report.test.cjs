#!/usr/bin/env node
/**
 * 换号通知 + 全部失败汇总的回归测试。
 *
 * 这块逻辑属于「跨进程序列化」：代理往响应头 / 响应体里塞，
 * 扩展再解出来给用户看。中间任何一环改了名字或格式都会静默失效
 * （用户只会看到「暂时不可用」，不知道是限流还是封号），所以单独测。
 *
 * 不需要起代理，只测纯函数部分。
 *
 *   node proxy/tests/failover-report.test.cjs
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const ROOT = path.join(__dirname, '..', '..');
let pass = 0;
let fail = 0;

function check(name, fn) {
  try {
    fn();
    console.log('  \u2713 ' + name);
    pass++;
  } catch (e) {
    console.log('  \u2717 ' + name + '\n      ' + (e?.message || e));
    fail++;
  }
}

// ── 从 extension.js 里抠出纯函数（它整体依赖 vscode，不能 require）──────
const extSrc = fs.readFileSync(path.join(ROOT, 'extension.js'), 'utf8');

function extractFn(name) {
  const start = extSrc.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`找不到函数 ${name}`);
  // 从函数头往后找第一个顶层 `}`（这些函数内部没有同级的 `}\n` 模式）
  let depth = 0;
  let i = extSrc.indexOf('{', start);
  const from = i;
  for (; i < extSrc.length; i++) {
    if (extSrc[i] === '{') depth++;
    else if (extSrc[i] === '}') {
      depth--;
      if (depth === 0) return extSrc.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name} 未闭合（起点 ${from}）`);
}

function extractConst(name) {
  const re = new RegExp(`^const ${name} = \\{[\\s\\S]*?^\\};`, 'm');
  const m = re.exec(extSrc);
  if (!m) throw new Error(`找不到常量 ${name}`);
  return m[0];
}

const sandbox = {};
const code = [
  extractConst('KIND_LABELS'),
  extractFn('kindLabel'),
  extractFn('parseUpstreamError'),
  'module.exports = { kindLabel, parseUpstreamError, KIND_LABELS };',
].join('\n\n');
const mod = { exports: {} };
// eslint-disable-next-line no-new-func
new Function('module', 'exports', code)(mod, mod.exports);
const { kindLabel, parseUpstreamError, KIND_LABELS } = mod.exports;

console.log('=== kindLabel：失败原因必须能读懂 ===');
check('积分用尽', () => assert.strictEqual(kindLabel('hard_credit'), '积分已用尽'));
check('账号被限制', () => assert.strictEqual(kindLabel('account_restricted'), '账号被限制'));
check('限流', () => assert.strictEqual(kindLabel('soft_rate'), '请求太频繁，已限流'));
check('登录失效', () => assert.strictEqual(kindLabel('session_dead'), '登录已失效'));
check('裸 HTTP 状态码', () => assert.strictEqual(kindLabel('http_429'), 'HTTP 429'));
check('未知分类原样返回', () => assert.strictEqual(kindLabel('weird_kind'), 'weird_kind'));
check('空值不崩', () => assert.strictEqual(kindLabel(''), ''));
check('undefined 不崩', () => assert.strictEqual(kindLabel(undefined), ''));
check('两种分类措辞不同（用户要能分辨）', () => {
  assert.notStrictEqual(kindLabel('hard_credit'), kindLabel('account_restricted'));
});
check('每个分类都有中文说明', () => {
  for (const k of ['hard_credit', 'soft_rate', 'account_restricted', 'session_dead',
    'model_busy', 'model_queue', 'channel_reject', 'policy_reject', 'not_found',
    'server', 'client', 'no_cred', 'network']) {
    assert.ok(KIND_LABELS[k], `缺 ${k}`);
  }
});

console.log('\n=== parseUpstreamError：逐账号明细 ===');
const envelope = (tried) => JSON.stringify({
  error: { message: '积分已用尽（HTTP 402）', type: 'hard_credit', detail: '', tried },
});

check('单个账号失败不带「各账号情况」', () => {
  const out = parseUpstreamError(envelope([
    { id: 'a', name: '193', kind: 'hard_credit', status: 402 },
  ]));
  assert.ok(out.includes('积分已用尽'));
  assert.ok(!out.includes('各账号情况'), '只有一个账号时不该出现汇总表');
});

check('多个账号失败列出逐个原因', () => {
  const out = parseUpstreamError(envelope([
    { id: 'a', name: '193', kind: 'hard_credit', status: 402 },
    { id: 'b', name: '初見', kind: 'account_restricted', status: 403 },
  ]));
  assert.ok(out.includes('193') && out.includes('积分已用尽'), out);
  assert.ok(out.includes('初見') && out.includes('账号被限制'), out);
  assert.ok(out.includes('各账号情况'), out);
});

check('message 里已有逐账号文字时不重复贴', () => {
  const msg = '积分已用尽（HTTP 402）\n193：积分已用尽；初見：账号被限制';
  const out = parseUpstreamError(JSON.stringify({
    error: {
      message: msg,
      detail: '',
      tried: [
        { id: 'a', name: '193', kind: 'hard_credit', status: 402 },
        { id: 'b', name: '初見', kind: 'account_restricted', status: 403 },
      ],
    },
  }));
  const n = out.split('各账号情况').length - 1;
  assert.strictEqual(n, 0, '不该再追加汇总表');
});

check('没有 tried 字段时退化为普通报错', () => {
  const out = parseUpstreamError(JSON.stringify({
    error: { message: '模型不存在（HTTP 400）', type: 'not_found', detail: '' },
  }));
  assert.strictEqual(out, '模型不存在（HTTP 400）');
});

check('非 JSON 原文原样返回', () => {
  assert.strictEqual(parseUpstreamError('plain text boom'), 'plain text boom');
});

check('空输入不崩', () => {
  assert.strictEqual(parseUpstreamError(''), '');
  assert.strictEqual(parseUpstreamError(undefined), '');
});

console.log('\n=== 代理侧：failoverHeaders 字段完备性 ===');
const proxySrc = fs.readFileSync(path.join(ROOT, 'proxy', 'workbuddy-proxy.mjs'), 'utf8');
check('代理导出 from-id / to-id / kind / region 四个头', () => {
  for (const h of ['x-wb-failover-from-id', 'x-wb-failover-to-id',
    'x-wb-failover-kind', 'x-wb-failover-region']) {
    assert.ok(proxySrc.includes(h), `缺 ${h}`);
  }
});
check('扩展侧读取这四个头', () => {
  for (const h of ['x-wb-failover-from-id', 'x-wb-failover-to-id',
    'x-wb-failover-kind', 'x-wb-failover-region']) {
    assert.ok(extSrc.includes(h), `扩展没读 ${h}`);
  }
});
check('rememberFailover 带上了 kind', () => {
  assert.ok(/rememberFailover\(res,\s*\{[\s\S]{0,400}?kind:/.test(proxySrc),
    '换号时没记原因，用户就分不清限额和封号');
});

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
