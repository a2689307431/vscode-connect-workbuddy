/**
 * 真实换号链路验证：让指定账号的前 N 次请求失败，看是否自动切到别的账号，
 * 并且响应头里带出「为什么换」。
 *
 * 需要真实账号 + 真实上游（会消耗少量积分），所以不进 CI。
 *
 *   node proxy/tests/failover-live.cjs <要弄失败的账号id> [另一个账号id]
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..', '..');
const PROXY = path.join(ROOT, 'proxy', 'workbuddy-proxy.mjs');
const PORT = 8877;

function startProxy(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROXY, '--port', String(PORT)], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => reject(new Error('启动超时\n' + out)), 25000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (/WB_PROXY_READY/.test(out)) { clearTimeout(timer); resolve({ child, log: () => out }); }
    });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.stdin.write('');
    child.stdin.on('error', () => {});
    child.on('exit', (c) => { clearTimeout(timer); reject(new Error(`退出 code=${c}\n${out}`)); });
  });
}

(async () => {
  const failId = process.argv[2];
  if (!failId) {
    console.error('用法: node proxy/tests/failover-live.cjs <账号id> [期望接手的账号id]');
    process.exit(2);
  }
  const expectId = process.argv[3] || '';

  const { child, log } = await startProxy({
    WB_PROXY_TOKEN: 'x',
    WB_TEST_FAIL: `${failId}:1`,
  });

  let pass = 0;
  let fail = 0;
  const check = (n, c, extra) => {
    if (c) { console.log('  ✓ ' + n); pass++; } else { console.log('  ✗ ' + n + (extra ? '  ' + extra : '')); fail++; }
  };

  try {
    // 确认模型列表里有可用模型
    const mres = await fetch(`http://127.0.0.1:${PORT}/v1/models?perAccount=1`, {
      headers: { authorization: 'Bearer x' },
    });
    const mj = await mres.json();
    const models = mj.data || [];
    const target = models.find((m) => m.id.startsWith(`@${failId}|`));
    if (!target) {
      console.log(`✗ 找不到账号 ${failId} 的模型（可用账号：${[...new Set(models.map((m) => m.id.split('|')[0]))].join(' ') }）`);
      process.exit(1);
    }
    console.log(`\n用模型 ${target.id} 发一条最少 token 的请求…`);

    const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: target.id,
        stream: false,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const hdr = (k) => res.headers.get(k);

    console.log('\n=== 换号结果 ===');
    check('HTTP 200', res.status === 200, `status=${res.status}`);
    check('带 x-wb-failover-from', !!hdr('x-wb-failover-from'), String(hdr('x-wb-failover-from')));
    check('带 x-wb-failover-to', !!hdr('x-wb-failover-to'), String(hdr('x-wb-failover-to')));
    check('带 x-wb-failover-from-id', hdr('x-wb-failover-from-id') === failId,
      `得到 ${hdr('x-wb-failover-from-id')}，期望 ${failId}`);
    check('带 x-wb-failover-kind（能说明原因）', !!hdr('x-wb-failover-kind'),
      `kind=${hdr('x-wb-failover-kind')}`);
    check('kind 是 hard_credit（WB_TEST_FAIL 合成的原因）',
      hdr('x-wb-failover-kind') === 'hard_credit', hdr('x-wb-failover-kind'));
    check('带 x-wb-failover-region', !!hdr('x-wb-failover-region'));
    if (expectId) {
      check('确实换到了指定账号', hdr('x-wb-failover-to-id') === expectId,
        `得到 ${hdr('x-wb-failover-to-id')}`);
    }
    const toId = hdr('x-wb-failover-to-id');
    check('接手的是别的账号', !!toId && toId !== failId, `to=${toId}`);

    // 失败账号应已进入冷却
    const a = await (await fetch(`http://127.0.0.1:${PORT}/accounts?region=cn`, {
      headers: { authorization: 'Bearer x' },
    })).json();
    const cd = (a.accounts || []).find((x) => x.id === failId);
    console.log('\n=== 冷却 ===');
    check('失败账号已冷却', !!cd && cd.cooldownSec > 0, cd ? `${cd.cooldownSec}s` : '没找到');

    console.log('\n--- 代理日志（换号相关）---');
    log().split('\n').filter((l) => /换号|冷却|✓ 账号|不可用/.test(l)).forEach((l) => console.log('  ' + l));
  } catch (e) {
    console.log('✗ 异常：' + (e?.stack || e));
    fail++;
  } finally {
    try { child.stdin.end(); } catch { /* ignore */ }
    await new Promise((r) => {
      const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } r(); }, 3000);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
  }

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})();

void fs;
