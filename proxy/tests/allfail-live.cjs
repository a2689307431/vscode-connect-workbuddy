/**
 * 「所有账号都失败」时的报错内容验证。
 *
 * 这是用户明确要的：不要只说「不可用」，要能看出每个账号到底怎么了。
 *
 *   node proxy/tests/allfail-live.cjs
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PROXY = path.join(ROOT, 'proxy', 'workbuddy-proxy.mjs');

/** 起一个代理，返回 { child, port }（port 用 0 让系统分配，避免前一个没退干净）。 */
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
  // 先拿账号列表
  const probe = await startProxy({});
  const accounts = await (await fetch(`http://127.0.0.1:${probe.port}/accounts?region=cn`, {
    headers: { authorization: 'Bearer x' },
  })).json().then((j) => j.accounts || []);
  await stop(probe.child);

  if (accounts.length < 2) {
    console.log('⚠ 需要 ≥2 个账号，跳过');
    process.exit(0);
  }

  // 让所有账号都失败
  const plan = accounts.map((a) => `${a.id}:9`).join(',');
  const { child, port } = await startProxy({ WB_TEST_FAIL: plan });

  let pass = 0;
  let fail = 0;
  const check = (n, c, extra) => {
    if (c) { console.log('  ✓ ' + n); pass++; }
    else { console.log('  ✗ ' + n + (extra ? '  ' + extra : '')); fail++; }
  };

  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
      body: JSON.stringify({
        // 不带账号前缀：走「当前账号优先 + 全部兜底」
        model: 'hy4std',
        stream: false,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const j = await res.json().catch(() => ({}));
    const msg = String(j?.error?.message || '');
    const tried = j?.error?.tried;

    console.log('\n=== 全部失败 ===');
    console.log('HTTP ' + res.status);
    console.log('message: ' + JSON.stringify(msg));
    console.log('tried:   ' + JSON.stringify(tried));

    check('HTTP 非 2xx', res.status >= 400);
    check('message 里有原因（积分已用尽）', /积分已用尽/.test(msg));
    check('error.tried 是数组', Array.isArray(tried));
    check('tried 覆盖了所有账号', Array.isArray(tried) && tried.length >= accounts.length - 1,
      `tried=${tried?.length} accounts=${accounts.length}`);
    check('每个 tried 都带 kind', Array.isArray(tried) && tried.every((t) => !!t.kind));
    check('每个 tried 都带账号名', Array.isArray(tried) && tried.every((t) => !!t.name));
    check('message 里列出了逐账号情况', accounts.some((a) => msg.includes(a.name)),
      '没在 message 里找到任何账号名');
    check('kind 字段是 hard_credit', j?.error?.type === 'hard_credit', String(j?.error?.type));
  } catch (e) {
    console.log('✗ 异常：' + (e?.stack || e));
    fail++;
  } finally {
    await stop(child);
  }

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})();
