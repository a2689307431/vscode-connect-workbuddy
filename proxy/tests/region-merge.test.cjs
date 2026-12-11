#!/usr/bin/env node
/**
 * 双区域合并的端到端验证（issue #1）。
 *
 *   node proxy/tests/region-merge.test.cjs
 *
 * ⚠️ **需要本机有真实 vault**（至少要有一个 cn 账号），所以**不进 CI**。
 *    做法：把真实 vault 复制一份到临时目录、把 domain 改成 www.workbuddy.ai
 *    伪装成国际账号，然后验证：
 *      · /accounts?all=1 合并两个区域
 *      · /v1/models?perAccount=1&all=1 两个区域的模型都在、都带前缀
 *      · /credits、/accounts/select 支持显式 region
 *      · /checkin/status?all=1 覆盖两个区域
 *      · 不带 all 的老请求行为不变（向后兼容）
 *
 * 测试数据的两个局限（不是代码问题）：
 *   ① 伪造凭据是复制品，cn / global 的 accountId 相同 → 无法验证
 *      「按 id 反查唯一区域」（真实场景国内号和国际号 id 必然不同）；
 *      这条路径由 region-model-id.test.cjs 用纯单测覆盖（区域前缀编解码）。
 *   ② token 是 cn 签发的，指向 .ai 网关必然 401 → 只验证「路由到 global」，
 *      不要求业务成功（断言用代理日志，不看 HTTP 状态码是否为 200）
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function findRealVault() {
  return [
    path.join(os.homedir(), 'AppData', 'Roaming', 'Code', 'User', 'globalStorage',
      'connect-workbuddy.vscode-connect-workbuddy', 'vault', 'cn'),
    path.join(os.homedir(), '.dsh', 'workbuddy-vault', 'cn'),
  ].find((d) => fs.existsSync(d)) || '';
}

function start(env) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['proxy/workbuddy-proxy.mjs', '--port', '0'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, WB_PROXY_TOKEN: 'x', ...env },
    });
    let o = '';
    const t = setTimeout(() => reject(new Error('超时\n' + o.slice(-800))), 90000);
    c.stdout.on('data', (d) => {
      o += d;
      const m = /WB_PROXY_READY port=(\d+)/.exec(o);
      if (m) { clearTimeout(t); resolve({ c, port: Number(m[1]), log: () => o }); }
    });
    c.stderr.on('data', (d) => { o += d; });
    c.stdin.write('');
    c.stdin.on('error', () => {});
    c.on('exit', (code) => { clearTimeout(t); reject(new Error('退出 ' + code)); });
  });
}

async function req(port, p, init = {}) {
  // ⚠️ 不能写成 { headers: {...}, ...init } —— init 里的 headers 会把 authorization 覆盖掉
  const { headers: initHeaders, ...rest } = init;
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    ...rest,
    headers: { authorization: 'Bearer x', ...(initHeaders || {}) },
  });
  return { status: r.status, j: await r.json().catch(() => ({})) };
}

(async () => {
  const real = findRealVault();
  if (!real) { console.log('找不到真实 vault'); process.exit(1); }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-region-'));
  const globalDir = path.join(tmp, 'vault', 'global');
  fs.mkdirSync(globalDir, { recursive: true });

  const files = fs.readdirSync(real).filter((f) => f.endsWith('.json'));
  const fakeIds = [];
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(path.join(real, f), 'utf8'));
    j.auth = { ...(j.auth || {}), domain: 'www.workbuddy.ai' };
    // ⚠️ 不能改 accountId：上游 scanAll() 用 workbuddyAccountId(credential)
    //    从**凭据内容**算 id，不认文件名也不认这个字段。改了反而对不上。
    //    代价是 cn / global 里会有相同 id（真实场景不会，但足以验证合并逻辑）。
    fs.writeFileSync(path.join(globalDir, f), JSON.stringify(j, null, 2));
    fakeIds.push(f.replace('.json', ''));
  }
  console.log(`伪造 global vault：${files.length} 个凭据，domain=www.workbuddy.ai\n`);

  const { c, port, log } = await start({
    WB_VAULT_DIR: path.join(tmp, 'vault'),
    WB_DSH_HOME: path.join(tmp, 'dsh-home'),
  });

  let pass = 0, fail = 0;
  const ok = (n, cond, extra = '') => {
    (cond ? pass++ : fail++);
    console.log(`  ${cond ? '✓' : '✗'} ${n}${extra ? '  ' + extra : ''}`);
  };

  try {
    console.log('=== 1. /accounts ===');
    const cn = await req(port, '/accounts?region=cn');
    const gl = await req(port, '/accounts?region=global');
    const all = await req(port, '/accounts?all=1');
    console.log(`  cn=${cn.j.count}  global=${gl.j.count}  all=${all.j.count}`);
    const regs = [...new Set((all.j.accounts || []).map((a) => a.region))];
    console.log(`  all 的区域: ${JSON.stringify(regs)}`);
    ok('global 区域能读到账号', gl.j.count > 0, String(gl.j.count));
    ok('all=1 = cn + global', all.j.count === cn.j.count + gl.j.count);
    ok('all 含两个区域', regs.length === 2, JSON.stringify(regs));
    ok('每条账号都带 region', (all.j.accounts || []).every((a) => a.region));
    ok('all=1 返回 regions 声明', Array.isArray(all.j.regions));

    console.log('\n=== 2. /v1/models?perAccount=1&all=1 ===');
    const mAll = await req(port, '/v1/models?perAccount=1&all=1');
    const list = mAll.j.data || [];
    const accIds = [...new Set(list.map((m) => m.account_id))];
    const modelRegs = [...new Set(list.map((m) => m.account_region))];
    console.log(`  ${list.length} 条, ${accIds.length} 个账号, 区域 ${JSON.stringify(modelRegs)}`);
    ok('两个区域的模型都在', modelRegs.length === 2, JSON.stringify(modelRegs));
    ok('全部带 @accountId| 前缀', list.every((m) => /^@[^|]+\|/.test(m.id)));
    ok('每条带 account_region', list.every((m) => !!m.account_region));
    ok('global 账号的模型标 global',
      list.some((m) => m.account_region === 'global'));

    console.log('\n=== 3. /credits 区域识别 ===');
    const gid = (gl.j.accounts || [])[0]?.id;
    const cid = (cn.j.accounts || [])[0]?.id;
    // ⚠️ 测试数据的局限：这里 cn / global 是同一份凭据复制出来的，id 相同。
    //    真实场景（国内号 vs 国际号）id 必然不同，所以这里主要验证
    //    「显式 region 生效」和「404 语义」，不验证 id 反查的唯一性。
    if (gid) {
      const r = await req(port, '/credits?id=' + gid + '&region=global');
      const msg = String(r.j.error?.message || '');
      console.log(`  显式 region=global → HTTP ${r.status}`);
      console.log(`    ${msg.slice(0, 100) || 'region=' + r.j.region}`);
      // ⚠️ 伪造凭据的 token 是 cn 签发的，指向 workbuddy.ai 必然被上游拒。
      //    所以这里只验证「确实路由到了 global」，不要求成功。
      const routedToGlobal = r.status === 200 || /workbuddy\.ai|global|gateway|edge/i.test(msg);
      ok('显式 region=global 被正确路由（可能因假凭据被拒）', routedToGlobal,
        `status=${r.status}`);
    }
    if (cid) {
      const r = await req(port, '/credits?id=' + cid);
      ok('不传 region 默认 cn', r.j.region === 'cn', 'region=' + r.j.region);
    }
    const bad = await req(port, '/credits?id=ffffffffffffffffffffffff');
    ok('不存在的 id → 404', bad.status === 404, 'status=' + bad.status);

    console.log('\n=== 4. /accounts/select ===');
    if (gid) {
      const r = await req(port, '/accounts/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: gid, region: 'global' }),
      });
      console.log(`  显式 region → ${r.status} region=${r.j.region}`);
      ok('切换账号支持显式 region', r.status === 200 && r.j.region === 'global',
        `${r.status} region=${r.j.region}`);
    }

    console.log('\n=== 5. /checkin/status?all=1 ===');
    const ck = await req(port, '/checkin/status?all=1');
    const ckRegs = [...new Set((ck.j.accounts || []).map((a) => a.region))];
    console.log(`  ${(ck.j.accounts || []).length} 个账号, 区域 ${JSON.stringify(ckRegs)}`);
    ok('签到状态含两个区域', ckRegs.length === 2, JSON.stringify(ckRegs));

    console.log('\n=== 6. 聊天按模型前缀路由 ===');
    const gModel = list.find((m) => m.account_region === 'global');
    if (gModel) {
      console.log(`  用 global 区域的模型: ${gModel.id.slice(0, 55)}…`);
      const r = await req(port, '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: gModel.id, stream: false, max_tokens: 8,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      console.log(`  → HTTP ${r.status}`);
      const msg = String(r.j?.error?.message || '');

      // ⚠️ 这里**不能**断言「请求成功」：伪造的 global 凭据是 cn token 复制品，
      //    打到 workbuddy.ai 网关必然 401 gateway_auth。这是测试数据的局限。
      //
      //    真正要验证的是「它被路由到了 global」，用代理自己的日志来证：
      //    区域前缀生效时，/chat/completions 会打印这一行。
      //    （默认区域是 cn，前缀是 global → 一定触发日志。）
      const routedToGlobal = log().includes('按模型前缀区域路由到 global');
      ok('模型 id 前缀里的区域生效（代理日志确认路由到 global）',
        routedToGlobal, routedToGlobal ? '' : '日志里没找到路由记录');
      ok('没有被静默发到国内站（假 token 被 .ai 网关拒）',
        r.status === 401 || r.status === 403,
        `status=${r.status} ${msg.slice(0, 60)}`);
    } else {
      ok('存在 global 区域的模型（供路由测试）', false);
    }

    console.log('\n=== 7. 向后兼容：不带 all 的老请求 ===');
    const legacy = await req(port, '/v1/models?perAccount=1');
    ok('老请求仍返回 cn 的模型', (legacy.j.data || []).length > 0,
      `${(legacy.j.data || []).length} 条`);
    ok('老请求不带 regions 字段', legacy.j.regions === undefined);
  } finally {
    try { c.stdin.end(); } catch { /* ignore */ }
    await new Promise((r) => {
      const t = setTimeout(() => { try { c.kill(); } catch { /* ignore */ } r(); }, 3000);
      c.once('exit', () => { clearTimeout(t); r(); });
    });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
