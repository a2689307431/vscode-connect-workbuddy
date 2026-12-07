/**
 * 区分「积分用尽」和「账号被限制」的验证。
 *
 * 这是用户的原话需求：之前版本会直接报错，能看出那个账号到底是限额了还是被封了。
 * 换号本身是好事，但不能因为「自动换了」就把原因吞掉。
 *
 * 用 WB_TEST_FAIL 给不同账号注入不同 kind，检查报错里是否逐账号说明。
 *
 *   node proxy/tests/mixed-kinds-live.cjs
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PROXY = path.join(ROOT, 'proxy', 'workbuddy-proxy.mjs');

function startProxy(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROXY, '--port', '0'], {
      cwd: ROOT, env: { ...process.env, ...env, WB_PROXY_TOKEN: 'x' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => reject(new Error('超时\n' + out)), 25000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      const m = /WB_PROXY_READY port=(\d+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ child, port: Number(m[1]) }); }
    });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.stdin.write('');
    child.stdin.on('error', () => {});
    child.on('exit', (c) => { clearTimeout(timer); reject(new Error(`退出 ${c}\n${out}`)); });
  });
}

async function stop(child) {
  try { child.stdin.end(); } catch { /* ignore */ }
  await new Promise((r) => {
    const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } r(); }, 3000);
    child.once('exit', () => { clearTimeout(t); r(); });
  });
}

(async () => {
  let pass = 0;
  let fail = 0;
  const check = (n, c, extra) => {
    if (c) { console.log('  ✓ ' + n); pass++; }
    else { console.log('  ✗ ' + n + (extra ? '  ' + extra : '')); fail++; }
  };

  // ── 账号列表 ──────────────────────────────────────────────────────
  const probe = await startProxy({});
  const accounts = await (await fetch(`http://127.0.0.1:${probe.port}/accounts?region=cn`, {
    headers: { authorization: 'Bearer x' },
  })).json().then((j) => j.accounts || []);
  await stop(probe.child);

  if (accounts.length < 2) {
    console.log('⚠ 需要 ≥2 个账号，跳过');
    process.exit(0);
  }

  // 给每个账号注入**不同**的失败原因（这样才看得出区分）
  const kinds = ['hard_credit', 'account_restricted', 'session_dead', 'soft_rate'];
  const plan = accounts.map((a, i) => `${a.id}:9`).join(',');
  const kindsPlan = accounts.map((a, i) => `${a.id}:${kinds[i % kinds.length]}`).join(',');

  const { child, port } = await startProxy({
    WB_TEST_FAIL: plan,
    WB_TEST_FAIL_KINDS: kindsPlan,
  });

  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'hy4std', stream: false, max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const j = await res.json().catch(() => ({}));
    const msg = String(j?.error?.message || '');
    const tried = j?.error?.tried || [];

    console.log('\n=== 混合原因 ===');
    console.log('message:\n' + msg);
    console.log('tried: ' + JSON.stringify(tried));

    const kindsSeen = new Set(tried.map((t) => t.kind));
    check('每个账号的原因都被记录', tried.length >= accounts.length - 1);
    check('原因不止一种（说明没有一律套同一个分类）', kindsSeen.size > 1,
      `只看到 ${[...kindsSeen].join(',')}`);
    check('有「积分已用尽」', /积分已用尽/.test(msg));
    check('有「账号被限制」', /账号被限制/.test(msg));
    check('两种措辞在报错里同时可辨', /积分已用尽/.test(msg) && /账号被限制/.test(msg));
    check('每个账号都带名字', tried.every((t) => !!t.name));
  } catch (e) {
    console.log('✗ 异常：' + (e?.stack || e));
    fail++;
  } finally {
    await stop(child);
  }

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})();
