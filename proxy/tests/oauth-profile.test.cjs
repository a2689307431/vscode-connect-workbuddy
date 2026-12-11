// OAuth 取资料 + 身份校验的单测（2026-12-12 用户实际踩坑）
//
// 背景：`/v2/plugin/login/account` 恒定返回 code=12151 且无 data，
// 导致 nickname/uin/uid 全空 → accountId 塌缩成 e44e62b3dcc4513e9130fab5
// → 命中幽灵名单被删 → 用户看到「登录成功但账号名是乱码、池子里没有」。
//
// 这个测试锁住三件事：
//   ① 用的是 `/v2/plugin/account`（不是 `/login/account`）
//   ② 业务码非 0 时不把空 data 当资料
//   ③ 身份字段全空时必须拒绝（不写库）
const fs = require('fs');
const crypto = require('crypto');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const src = fs.readFileSync('proxy/workbuddy-proxy.mjs', 'utf8');

function slice(startMarker, endMarker, from = 0) {
  const a = src.indexOf(startMarker, from);
  const b = src.indexOf(endMarker, a + startMarker.length);
  if (a < 0 || b < 0) throw new Error(`找不到代码段: ${startMarker} .. ${endMarker}`);
  return src.slice(a, b);
}

// 从注释里的「第 ④ 步」定位到 oauthStart 之前 —— 这一段是纯函数区，
// 不含顶层 await / import，可以塞进 new Function。
const ANCHOR = 'const OAUTH_API_PREFIX = \'/v2/plugin\';';
const anchorAt = src.indexOf(ANCHOR);
if (anchorAt < 0) throw new Error('找不到 OAUTH_API_PREFIX 定义');

// oauthCollectAccount 定义在 oauthStart 之后，所以要跳过中间那段再拼回来
const code =
  slice(ANCHOR, '/** ① 申请 state，返回要打开的授权页。 */', anchorAt) +
  slice('/** ④ 拿账号资料，组装成 Store 能接受的凭据。 */', '/** ③ 轮询一次登录结果');

const mod = { exports: {} };
new Function('module', 'log', 'fetch', 'AbortSignal',
  code + `
module.exports = { oauthCollectAccount, OAUTH_ACCOUNT_PATH, OAUTH_API_PREFIX };
`)(
  mod,
  () => {},
  (...args) => globalThis.__fakeFetch(...args),
  AbortSignal,
);
const { oauthCollectAccount, OAUTH_ACCOUNT_PATH, OAUTH_API_PREFIX } = mod.exports;

console.log('=== 端点路径 ===');
ok('取资料用 /v2/plugin/account', OAUTH_ACCOUNT_PATH === '/v2/plugin/account', OAUTH_ACCOUNT_PATH);
ok('绝不是 /login/account（那个恒定 12151）',
  !OAUTH_ACCOUNT_PATH.includes('/login/'), OAUTH_ACCOUNT_PATH);
ok('前缀仍是 /v2/plugin', OAUTH_API_PREFIX === '/v2/plugin');

// ── 用假 fetch 跑 oauthCollectAccount ────────────────────────────────
function fakeFetchOnce(response) {
  const calls = [];
  globalThis.__fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      status: response.status ?? 200,
      json: async () => response.body,
      text: async () => JSON.stringify(response.body),
    };
  };
  return calls;
}

const session = { base: 'https://www.codebuddy.cn', region: 'cn' };
const tokenData = {
  accessToken: 'AT',
  refreshToken: 'RT',
  expiresIn: 3600,
  domain: 'www.workbuddy.cn',
};

(async () => {
  console.log('\n=== 正常情况：拿到完整身份 ===');
  let calls = fakeFetchOnce({
    body: {
      code: 0,
      msg: 'OK',
      data: { uid: 'u-1', nickname: '初見', uin: '330129094477', type: 'personal' },
    },
  });
  let cred = await oauthCollectAccount(session, 'AT', tokenData);
  ok('请求打到 /v2/plugin/account',
    calls[0].url === 'https://www.codebuddy.cn/v2/plugin/account', calls[0].url);
  ok('带了 Bearer', /^Bearer /.test(calls[0].init.headers.Authorization));
  ok('带了 X-Domain', calls[0].init.headers['X-Domain'] === 'www.workbuddy.cn');
  ok('nickname 取到', cred.nickname === '初見', cred.nickname);
  ok('uin 取到', cred.uin === '330129094477', cred.uin);
  ok('uid 取到', cred.uid === 'u-1', cred.uid);
  ok('accessToken 透传', cred.accessToken === 'AT');

  console.log('\n=== 旧 bug 复现：code=12151 且 data 为空 ===');
  calls = fakeFetchOnce({ body: { code: 12151, msg: '12151:not choose login account' } });
  cred = await oauthCollectAccount(session, 'AT', tokenData);
  ok('不把空 data 当资料 → nickname 空', !cred.nickname, JSON.stringify(cred.nickname));
  ok('uin 空', !cred.uin);
  ok('uid 空', !cred.uid);
  // 这三个都空 → workbuddyAccountId 会塌缩成幽灵 id
  const stable = cred.uin ?? cred.uid ?? cred.nickname ?? 'unknown';
  const collapsed = crypto.createHash('sha256')
    .update(`workbuddy\0${stable}`).digest('hex').slice(0, 24);
  ok('塌缩 id 正是幽灵 id e44e62b3...', collapsed === 'e44e62b3dcc4513e9130fab5', collapsed);

  console.log('\n=== code=200 也算成功（上游两种成功码）===');
  calls = fakeFetchOnce({ body: { code: 200, data: { uid: 'u-2', nickname: 'X' } } });
  cred = await oauthCollectAccount(session, 'AT', tokenData);
  ok('code=200 时取到 nickname', cred.nickname === 'X', cred.nickname);

  console.log('\n=== 网络失败：不崩，返回空身份（由调用方拒绝）===');
  globalThis.__fakeFetch = async () => { throw new Error('ECONNRESET'); };
  cred = await oauthCollectAccount(session, 'AT', tokenData);
  ok('异常不抛出', !!cred && typeof cred === 'object');
  ok('身份为空', !cred.nickname && !cred.uin && !cred.uid);

  console.log('\n=== 源码里必须有源头拦截（身份全空拒绝写库）===');
  ok('oauthPoll 里有「身份字段全空」的拒绝分支',
    /if \(!credential\.nickname && !credential\.uin && !credential\.uid\)/.test(src));
  ok('拒绝时返回 error 而不是继续 addOAuthAccount',
    /身份字段全空，拒绝写入 vault/.test(src));

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
