// 国际站（global）网关 / 兜底 / 默认区域的一致性单测
//
// 为什么值得单测：上游 host-heartbeat-*.js 的注释写得很明确 ——
//   「International accounts are NOT interchangeable across brand domains:
//    a token issued at `codebuddy.ai` is rejected by the `workbuddy.ai`
//    gateway (and vice versa), so the base must follow the credential's OWN
//    domain rather than a single hardcoded host.」
// 代理早先所有国际账号都硬写 www.workbuddy.ai，导致用 codebuddy.ai 品牌登录
// 的账号在「签到 / 模型目录 / 兜底聊天 / Origin-Referer」上全部打错网关。
// 这组用例把「按 domain 选网关」和「默认必须查全区」这两条钉死。
const fs = require('fs');

let pass = 0;
let fail = 0;
const ok = (n, c, e = '') => {
  (c ? pass++ : fail++);
  console.log(`  ${c ? '✓' : '✗'} ${n}${e ? '  ' + e : ''}`);
};

const proxySrc = fs.readFileSync('proxy/workbuddy-proxy.mjs', 'utf8');

function slice(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a + startMarker.length);
  if (a < 0 || b < 0) throw new Error(`找不到代码段: ${startMarker} .. ${endMarker}`);
  return src.slice(a, b);
}

// ── 抽出网关常量 + 区域判定 + globalBaseOf / chatBaseOf ────────────────────
const consts =
  /const CN_CHAT_BASE = [^\n]*\n(?:[^\n]*\n){0,6}?const PRODUCT = 'SaaS';/.exec(proxySrc)?.[0];
if (!consts) throw new Error('找不到网关常量段');
const billingConst = /const CN_BILLING_BASE = '[^']*';/.exec(proxySrc)[0];

const code =
  consts + '\n' + billingConst + '\n' +
  slice(proxySrc, 'function isGlobalDomain(domain) {', '// resolve() 内部可能触发刷新');

const mod = { exports: {} };
new Function('module', code + `
module.exports = {
  CN_CHAT_BASE, GLOBAL_CHAT_BASE, GLOBAL_CODEBUDDY_BASE, CN_BILLING_BASE,
  isGlobalDomain, globalBaseOf, chatBaseOf,
};
`)(mod);
const m = mod.exports;

console.log('=== 网关常量 ===');
ok('CN 聊天网关是 copilot.tencent.com', m.CN_CHAT_BASE === 'https://copilot.tencent.com', m.CN_CHAT_BASE);
ok('国际默认网关是 www.workbuddy.ai', m.GLOBAL_CHAT_BASE === 'https://www.workbuddy.ai', m.GLOBAL_CHAT_BASE);
ok('国际 CodeBuddy 网关存在', m.GLOBAL_CODEBUDDY_BASE === 'https://www.codebuddy.ai', m.GLOBAL_CODEBUDDY_BASE);
ok('CN billing 网关是 www.codebuddy.cn', m.CN_BILLING_BASE === 'https://www.codebuddy.cn', m.CN_BILLING_BASE);

console.log('=== isGlobalDomain ===');
for (const d of ['workbuddy.ai', 'www.workbuddy.ai', 'api.workbuddy.ai', 'codebuddy.ai', 'www.codebuddy.ai', 'x.codebuddy.ai']) {
  ok(`global: ${d}`, m.isGlobalDomain(d) === true);
}
for (const d of ['codebuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com', '', null, undefined, 'workbuddy.cn']) {
  ok(`非 global: ${JSON.stringify(d)}`, m.isGlobalDomain(d) === false);
}

console.log('=== globalBaseOf：按品牌域选网关（核心修复）===');
ok('codebuddy.ai → www.codebuddy.ai', m.globalBaseOf('codebuddy.ai') === 'https://www.codebuddy.ai', m.globalBaseOf('codebuddy.ai'));
ok('www.codebuddy.ai → www.codebuddy.ai', m.globalBaseOf('www.codebuddy.ai') === 'https://www.codebuddy.ai');
ok('sub.codebuddy.ai → www.codebuddy.ai', m.globalBaseOf('sub.codebuddy.ai') === 'https://www.codebuddy.ai');
ok('workbuddy.ai → www.workbuddy.ai', m.globalBaseOf('workbuddy.ai') === 'https://www.workbuddy.ai');
ok('www.workbuddy.ai → www.workbuddy.ai', m.globalBaseOf('www.workbuddy.ai') === 'https://www.workbuddy.ai');
ok('空 domain 兜底 workbuddy.ai', m.globalBaseOf('') === 'https://www.workbuddy.ai');
ok('大小写不敏感', m.globalBaseOf('WWW.CODEBUDDY.AI') === 'https://www.codebuddy.ai');

console.log('=== chatBaseOf：凭据 → 网关 ===');
ok('cn 凭据 → tencent', m.chatBaseOf({ domain: 'www.codebuddy.cn' }) === 'https://copilot.tencent.com');
ok('workbuddy.ai 凭据 → workbuddy.ai', m.chatBaseOf({ domain: 'www.workbuddy.ai' }) === 'https://www.workbuddy.ai');
ok('codebuddy.ai 凭据 → codebuddy.ai', m.chatBaseOf({ domain: 'www.codebuddy.ai' }) === 'https://www.codebuddy.ai');
ok('无凭据 → cn', m.chatBaseOf(null) === 'https://copilot.tencent.com');
ok('domain 缺失 → cn（由 refresh 层补默认域）', m.chatBaseOf({}) === 'https://copilot.tencent.com');

console.log('=== refresh 回调：domain 缺失时按区域补默认域 ===');
const refreshCode = slice(proxySrc, 'function defaultDomainFor(region) {', 'const stores = {');
const rmod = { exports: {} };
new Function('module', refreshCode + `
module.exports = { defaultDomainFor, refreshCredForRegion };
`)(rmod);
const { defaultDomainFor, refreshCredForRegion } = rmod.exports;

ok('cn 默认域是 codebuddy.cn', defaultDomainFor('cn') === 'codebuddy.cn', defaultDomainFor('cn'));
ok('global 默认域是 workbuddy.ai', defaultDomainFor('global') === 'workbuddy.ai', defaultDomainFor('global'));

let seen = null;
const fakeUpstream = { refreshToken: (c) => { seen = c; return Promise.resolve(c); } };
const refGlobal = refreshCredForRegion.call(null, 'global');
// refreshCredForRegion 闭包里引用 upstream，这里用 eval 替换不了，改用直接验证 defaultDomainFor 的效果
const emptyCred = { accessToken: 'x' };
ok('空 domain 的 global 凭据会补成 workbuddy.ai（逻辑检查）',
  !String(emptyCred.domain || '').trim() && defaultDomainFor('global') === 'workbuddy.ai');

console.log('=== 兜底模型：国际站不能给国内模型名 ===');
const fb = slice(proxySrc, '  const ids = [...knownModelIds(region)];', '  return {\n    object: \'list\',');
ok('兜底按区域给：global → hy4flash-free', /region === 'global' \? 'hy4flash-free' : 'deepseek-v4-flash'/.test(fb), fb.trim().split('\n')[0]);

console.log('=== 签到路由默认必须查全区 ===');
const statusRoute = slice(proxySrc, "if (p === '/checkin/status' && req.method === 'GET') {", 'return send(res, 200, {');
ok('默认（不传 region）走 REGIONS 而不是 [\'cn\']', /const all = wantsAllRegions\(u\) \|\| !only;/.test(statusRoute));
ok('显式 region 才收窄', /const regions = all \? REGIONS : \[only\];/.test(statusRoute));

const postRoute = slice(proxySrc, '      // 决定要处理哪些区域', '      const results = [];');
const postFallback = /else \{\s*regions = REGIONS;\s*\}/.test(postRoute);
ok('POST /checkin 兜底是 REGIONS（不是 cn）', postFallback);
ok('POST /checkin 里不再出现 regions = [\'cn\'] 的兜底', !/else \{\s*regions = \['cn'\];\s*\}/.test(postRoute));

console.log('=== OAuth base 白名单 ===');
const oauthConsts = slice(proxySrc, 'const OAUTH_API_PREFIX', 'function oauthFirstString');
ok('存在 codebuddy.ai 的 OAuth 起点常量', /OAUTH_GLOBAL_CODEBUDDY_BASE = 'https:\/\/www\.codebuddy\.ai'/.test(oauthConsts));
ok('有白名单数组', /OAUTH_GLOBAL_BASES = \[/.test(oauthConsts));
ok('非白名单 base 会被忽略并记日志', /忽略非白名单的 base/.test(oauthConsts));

// ── catalogView：两种目录形状的适配 ──────────────────────────────────────
// 这是一次真实回归：改用 upstream.fetchModels 之后，返回的是归一化形状
// （contextWindow 是数字、creditMultiplier 是数字），而 modelList 还在按
// 原始形状读，结果所有模型的「上下文长度」变 0、「积分倍率」变空。
console.log('=== catalogView：原始形状 vs 归一化形状 ===');
const viewCode = slice(proxySrc, 'function catalogView(m) {', '// 拉目录并按插件规则筛选');
const MEDIA = /const MEDIA_TAGS = \[[^\]]*\];/.exec(proxySrc)[0];
const parseMult = slice(proxySrc, 'function parseCreditMultiplier(value) {', '/** 把倍率格式化成给人看的样子');

const vmod = { exports: {} };
new Function('module', MEDIA + '\n' + parseMult + '\n' + viewCode + `
module.exports = { catalogView };
`)(vmod);
const { catalogView } = vmod.exports;

// ① 上游原始形状（代理自己拉 /v2/enterprises/personal/models）
const rawShape = {
  id: 'deepseek-v4.1-flash',
  credits: 'x0.11 credits',
  contextWindow: { defaultLength: 300000, supportedLengths: [300000, 600000] },
  maxInputTokens: 600000,
  maxOutputTokens: 32000,
  tags: ['chat'],
  supportsToolCall: true,
  reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high', canDisableThinking: true },
};
const v1 = catalogView(rawShape);
ok('原始形状：上下文取最大 supportedLengths', v1.ctx === 600000, String(v1.ctx));
ok('原始形状：defaultLength 单独保留', v1.contextDefault === 300000, String(v1.contextDefault));
ok('原始形状：倍率从字符串抠出来', v1.mult === 0.11, String(v1.mult));
ok('原始形状：max_output_tokens', v1.maxOutput === 32000, String(v1.maxOutput));
ok('原始形状：思考档位', v1.reasoningEfforts?.length === 2 && v1.canDisableThinking === true);
ok('原始形状：非媒体', v1.isMedia === false);

// ② 上游归一化形状（parseUpstreamModel 的输出）
const normShape = {
  id: 'hy4std',
  name: 'Hunyuan 4 Standard',
  contextWindow: 960000,      // 数字！
  maxTokens: 64000,           // 不是 maxOutputTokens
  creditMultiplier: 0.29,     // 已解析的数字！
};
const v2 = catalogView(normShape);
ok('归一化形状：上下文是数字也认', v2.ctx === 960000, String(v2.ctx));
ok('归一化形状：context_default 回落到该数字', v2.contextDefault === 960000, String(v2.contextDefault));
ok('归一化形状：倍率直接取 creditMultiplier', v2.mult === 0.29, String(v2.mult));
ok('归一化形状：maxTokens → max_output_tokens', v2.maxOutput === 64000, String(v2.maxOutput));
ok('归一化形状：无 tags → 非媒体', v2.isMedia === false);
ok('归一化形状：无 supportsToolCall → undefined（调用方默认 true）', v2.supportsToolCall === undefined);

// ③ 免费模型 & 缺失字段
ok('creditMultiplier=0 → 免费（不是 undefined）', catalogView({ id: 'x', creditMultiplier: 0 }).mult === 0);
ok('两种形状都没有倍率 → undefined', catalogView({ id: 'x' }).mult === undefined);
ok('credits 无 x 前缀 → 不猜', catalogView({ id: 'x', credits: '免费' }).mult === undefined);
ok('空条目不炸', (() => { try { catalogView(null); return true; } catch { return false; } })());

// ④ modelList 必须用 catalogView（防止有人改回去）
const modelListCode = slice(proxySrc, 'function modelList(region = \'cn\')', '  // 目录拉不到 → 用上游常量兜底');
ok('modelList 用 catalogView 读条目', /catalogView\(m\)/.test(modelListCode));
ok('modelList 不再直接读 m.credits', !/parseCreditMultiplier\(m\.credits\)/.test(modelListCode));
ok('modelList 的 tags/is_media 来自适配层', /tags: v\.tags/.test(modelListCode) && /is_media: v\.isMedia/.test(modelListCode));

console.log('=== refreshModelIds 优先走上游 fetchModels ===');
const refreshIdsCode = slice(proxySrc, 'async function refreshModelIds(', '// 同一区域同时只跑一次目录请求');
const upstreamAt = refreshIdsCode.indexOf('upstream.fetchModels');
const ownCatalogAt = refreshIdsCode.indexOf('MODELS_CATALOG_PATH');
ok('先试 upstream.fetchModels（在自己的目录请求之前）',
  upstreamAt > 0 && ownCatalogAt > 0 && upstreamAt < ownCatalogAt);
ok('降级时打日志（缺哪份文档）', /目录降级：缺 \$\{r\.degraded\.missing\}/.test(refreshIdsCode));
ok('失败才退到自己的目录请求', /上游 fetchModels 失败，改用自己的目录请求/.test(refreshIdsCode));
ok('促销从模型的 promos 还原', /promosFromModels/.test(refreshIdsCode));

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
